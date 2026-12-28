import { unsafeNarrow } from "./unsafe-narrow.js";
import { isObjectValue, isJsonString, isJsonNumber, optionalFields } from "./json-value.js";
import type { WireInput, JsonObject } from "./json-value.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { CodeModeRegistry } from "./code-mode-registry.js";
import { CodeModeExecutions, MAX_CODE_MODE_YIELD_MS, type ExecutionSnapshot } from "./code-mode-executions.js";
import {
  isArtifactDownloadSupportedPlatform,
  registerArtifactTools,
} from "./artifact-tools.js";
import { loadConfig, type ServerConfig } from "./config.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import {
  logEvent,
  requestIp,
  requestPath,
} from "./logger.js";
import { readFileTool } from "./pi-tools.js";
import { ViewFileStore } from "./view-files.js";
import { UploadFileStore, writeUploadedFile } from "./upload-files.js";
import { VIEW_FILE_NAMES } from "./tool-surfaces/gemini.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import {
  compileMcpRegistrationSurface,
  createModernMcpServerAdapter,
  modernMcpAdapterErrorLogFields,
  type McpRegistrationTarget,
} from "./mcp-modern-server.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { conversationScopeIdFromRequestMeta } from "./request-meta.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import { MCPISHCODE_VERSION } from "./version.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import {
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import {
  buildLocalAgentCatalog,
  buildLocalAgentProviderStatuses,
  formatLocalAgentProviderStatusSummary,
  type LocalAgentProviderStatus,
} from "./local-agent-catalog.js";
import {
  detectToolSurface,
  getToolSurface,
  type ToolSurfaceName,
} from "./tool-surfaces/index.js";
import {
  logFailedToolResponse,
  logToolCall,
  textBlock,
} from "./tool-surfaces/shared.js";
import {
  toolNames,
  workspaceIdDescription,
  type ToolContent,
  type ToolSurface,
} from "./tool-surfaces/types.js";

function mcpServerInfo() {
  return {
    name: "mcpishcode",
    title: "MCPishCode",
    version: MCPISHCODE_VERSION,
    description:
      "Coding tools for project workspaces. Open each project or worktree once, then reuse its workspace_id.",
  };
}

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderStatus[];
  close(): Promise<void>;
}

// Keep the local origin alive longer than the reverse proxy's pooled connection.
// Node must also advertise this timeout itself, so MCP responses drop hop-by-hop headers below.
export const DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5 * 60 * 1_000;

export function configureHttpServer(httpServer: HttpServer): void {
  httpServer.keepAliveTimeout = DEVSPACE_HTTP_KEEP_ALIVE_TIMEOUT_MS;
}

type TrackToolActivity = <T>(operation: () => Promise<T>) => Promise<T>;

class ToolActivityTracker {
  private readonly active = new Set<Promise<WireInput>>();

  readonly track: TrackToolActivity = <T>(operation: () => Promise<T>): Promise<T> => {
    const promise = operation();
    this.active.add(promise);
    const remove = () => this.active.delete(promise);
    void promise.then(remove, remove);

    return promise;
  };

  async waitForIdle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled(Array.from(this.active));
    }
  }
}

function serverInstructions(
  config: ServerConfig,
  toolSurface: ToolSurface,
): string {
  if (config.experimentalCodeMode) {
    return "Call open_workspace once per project or worktree, then use the returned Code Mode tool signatures to call workspace primitives through execute. Await relevant operations; use poll_execution for long-running scripts and cancel_execution when no longer needed.";
  }

  const artifactInstruction =
    config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
      ? " When the user provides an attached or generated file that needs to be added to the workspace, pass the provided file directly to download_artifact with the existing workspace_id and a suitable relative destination path. Do not reconstruct attached files manually."
      : "";

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches one, use ${toolNames.read} with the returned skill path before proceeding. `
    : "";

  const agents = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in available_agents_files, use ${toolNames.read} to inspect that instruction file and follow it. `;
  const common = `Call ${toolNames.openWorkspace} when starting work in a project folder or isolated worktree without a usable workspace_id, then reuse the returned workspace_id for subsequent operations in that workspace.`;

  return `${common} ${toolSurface.instructions({ agents, skills })}${artifactInstruction}`;
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  description: string;
  model?: string;
  effort?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const effort = agent.effort ? `, effort ${agent.effort}` : "";

  return `${agent.name} (${agent.provider}${model}${effort}): ${agent.description}`;
}

function formatAvailableAgentProvider(provider: {
  id: string;
  model?: string;
  effort?: string;
  note?: string;
}): string {
  const details = [
    provider.model ? `model ${provider.model}` : undefined,
    provider.effort ? `effort ${provider.effort}` : undefined,
    provider.note,
  ].filter(Boolean).join(", ");

  return `${provider.id}${details ? ` (${details})` : ""}`;
}

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

// ChatGPT may retain the pre-snake_case workspace argument in cached tool calls.
// Normalize only that known alias at the HTTP edge; the public schema remains canonical.
function normalizeCachedWorkspaceArgument(body: WireInput): boolean {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as JsonObject;

  if (request.method !== "tools/call") return true;
  const params = request.params;

  if (!params || !isObjectValue(params) || Array.isArray(params)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const args = (params as JsonObject).arguments;

  if (!args || !isObjectValue(args) || Array.isArray(args)) return true;
  // SAFETY: The surrounding checks or construction already match this type.
  const values = args as JsonObject;

  if (!Object.hasOwn(values, "workspaceId")) return true;

  if (Object.hasOwn(values, "workspace_id") && values.workspace_id !== values.workspaceId) {
    return false;
  }

  if (!Object.hasOwn(values, "workspace_id")) values.workspace_id = values.workspaceId;
  delete values.workspaceId;

  return true;
}

function requestLogFields(req: Request, config: ServerConfig): JsonObject {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function rpcRequestLogFields(body: WireInput): JsonObject {
  if (!body || !isObjectValue(body) || Array.isArray(body)) return {};
  // SAFETY: The surrounding checks or construction already match this type.
  const request = body as { id?: unknown; method?: unknown };

  return {
    rpcId: request.id,
    rpcMethod: request.method,
  };
}

function nodeMcpResponse(response: globalThis.Response): globalThis.Response {
  const headers = new Headers(response.headers);

  // Connection is hop-by-hop state owned by Node's HTTP server. Preserving an
  // application-supplied value prevents Node from advertising its real socket
  // lifetime and can make a proxy reuse a connection while the server closes it.
  headers.delete("connection");
  headers.delete("keep-alive");
  headers.delete("transfer-encoding");

  return new globalThis.Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createMcpServer(
  config: ServerConfig,
  surface: ToolSurfaceName,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  resolveLocalAgentProviders: () => LocalAgentProviderStatus[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  trackToolActivity?: TrackToolActivity,
): McpServer {
  const toolSurface = getToolSurface(config.experimentalCodeMode ? "codex" : surface);

  const server = new McpServer(
    mcpServerInfo(),
    {
      instructions: serverInstructions(config, toolSurface),
    },
  );

  const codeModeRegistry = config.experimentalCodeMode ? new CodeModeRegistry() : undefined;
  const codeModeExecutions = codeModeRegistry ? new CodeModeExecutions(codeModeRegistry, processSessions) : undefined;
  registerMcpSurface(
    server,
    config,
    toolSurface,
    workspaces,
    processSessions,
    resolveLocalAgentProviders,
    incomingArtifactAdapters,
    trackToolActivity,
    codeModeRegistry,
    codeModeExecutions,
  );

  if (codeModeExecutions) {
    // Scripts and the commands they start must not outlive the MCP server that ran them.
    const close = server.close.bind(server);
    server.close = async () => {
      await codeModeExecutions.shutdown();
      await close();
    };

    const onclose = server.server.onclose;
    server.server.onclose = () => {
      onclose?.();
      void codeModeExecutions.shutdown();
    };
  }

  return server;
}

function registerMcpSurface(
  server: McpRegistrationTarget,
  config: ServerConfig,
  toolSurface: ToolSurface,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  resolveLocalAgentProviders: () => LocalAgentProviderStatus[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  trackToolActivity?: TrackToolActivity,
  codeModeRegistry?: CodeModeRegistry,
  codeModeExecutions?: CodeModeExecutions,
  viewFiles = new ViewFileStore(),
  uploadFiles = new UploadFileStore(),
): void {
  const textOnlyTarget = withTextOnlyToolResults(server);
  const registrationTarget = trackToolActivity
    ? withTrackedToolHandlers(textOnlyTarget, trackToolActivity)
    : textOnlyTarget;

  const internalTarget = codeModeRegistry?.registrationTarget ?? registrationTarget;

  registrationTarget.registerTool(
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Start work in a project directory or isolated worktree when no usable workspace_id exists for it. During continued work, reuse the existing workspace_id instead of calling this tool again. By default this uses the actual checkout; set mode=\"worktree\" for isolated or parallel work.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout, which works in the actual directory. Use worktree for isolated or parallel Git work.",
          ),
        base_ref: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, base_ref }, { _meta }) => {
      const startedAt = performance.now();
      const baseRef = base_ref;

      const {
        workspace,
        agentsFiles,
        availableAgentsFiles,
        workspaceReused,
        includeBootstrapContext,
      } = await workspaces.openWorkspace(
        { path, mode, baseRef },
        { conversationScopeId: conversationScopeIdFromRequestMeta(_meta) },
      );

      const preloadSubagents = config.subagents.enabled
        && config.subagents.instructions === "preload";

      const subagentsSkill = workspace.skills.find((skill) => skill.name === "subagents");

      const preloadedSubagentInstructions = preloadSubagents && subagentsSkill
        ? readFileSync(subagentsSkill.filePath, "utf8")
        : undefined;

      const bootstrapSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .filter((skill) => !(preloadSubagents && skill.name === "subagents"))
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));

      const agentCatalog = buildLocalAgentCatalog(
        config.subagents,
        workspace.agentProfiles,
        resolveLocalAgentProviders(),
      );

      const bootstrapAgentProviders = agentCatalog.providers
        .filter((provider) => provider.usable)
        .map((provider) => ({
          id: provider.id,
          model: provider.model,
          effort: provider.effort,
          note: provider.note,
        }));

      const bootstrapAgents = agentCatalog.profiles;

      const bootstrapAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));

      const bootstrapAvailableAgentsFiles = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));

      const visibleSkills = includeBootstrapContext ? bootstrapSkills : [];
      const visibleAgentProviders = includeBootstrapContext ? bootstrapAgentProviders : [];
      const visibleAgents = includeBootstrapContext ? bootstrapAgents : [];
      const loadedAgentsFiles = includeBootstrapContext ? bootstrapAgentsFiles : [];
      const availableAgentsFileOutputs = includeBootstrapContext ? bootstrapAvailableAgentsFiles : [];

      const bootstrapInstruction = config.skillsEnabled
        ? "Use this workspace_id for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agents_files instructions. Before working under a path listed in available_agents_files, read that instruction file. When a task matches an available skill in skills, read its path before proceeding."
        : "Use this workspace_id for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agents_files instructions. Before working under a path listed in available_agents_files, read that instruction file.";

      const workspaceInstruction = workspaceReused
        ? [
            `Workspace already open as ${workspace.id}.`,
            "Continue with this workspace_id.",
            "Keep following the project instructions, nested instruction files, skills, agent profiles, and diagnostics already provided for this workspace.",
          ].join("\n\n")
        : workspace.mode === "worktree"
          ? "Use this workspace_id for subsequent work in this isolated worktree. Keep reusing it while working in this worktree. Follow the project instructions, nested instruction files, skills, agent profiles, and diagnostics returned for it."
          : bootstrapInstruction;

      const instruction = preloadedSubagentInstructions && includeBootstrapContext
        ? [
            workspaceInstruction,
            "Subagent workflow instructions:",
            preloadedSubagentInstructions,
          ].join("\n\n")
        : workspaceInstruction;

      const codeMode = codeModeRegistry
        ? { language: "javascript" as const, tool_signatures: codeModeRegistry.signatures() }
        : undefined;

      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            workspaceReused
              ? `Workspace already open as ${workspace.id}.`
              : workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${workspace.id}.`
                : `Opened workspace ${workspace.id}.`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            workspace.sourceRoot ? `Source root: ${workspace.sourceRoot}` : undefined,
            workspace.worktree ? `Worktree: ${JSON.stringify(workspace.worktree)}` : undefined,
            includeBootstrapContext && workspace.skillDiagnostics.length > 0
              ? `Skill diagnostics: ${JSON.stringify(workspace.skillDiagnostics)}` : undefined,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions:
${loadedAgentsFiles.map((file) => `--- ${file.path} ---
${file.content}`).join("\n\n")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills:
${visibleSkills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`).join("\n")}`
              : undefined,
            visibleAgentProviders.length > 0
              ? `Available subagent providers: ${visibleAgentProviders.map(formatAvailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            instruction,
            codeMode ? [
              "Code Mode: tools below are available inside execute({code}) as tools.name(args), with workspace_id automatically bound.",
              "Scripts are JavaScript async function bodies: top-level await and return work. No Node APIs, filesystem, imports, or network.",
              "Use Promise.allSettled for independent calls; await operations whose completion matters. Check running process results and poll them using tools.write_stdin.",
              "Scripts longer than the initial yield return execution_id; use poll_execution. Inspect final changes with a workspace shell command.",
              codeMode.tool_signatures,
            ].join("\n") : undefined,
          ].filter(Boolean).join("\n"),
        },
      ];

      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return { content: resultContent };
    },
  );

  internalTarget.registerTool(
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read all or part of a file in a workspace.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read the returned skill path before proceeding."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspace_id: z
          .string()
          .describe(workspaceIdDescription),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path relative to the workspace root, or a skill path returned by open_workspace."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const readPath = await workspaces.resolveReadPath(workspace, input.path);

      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        { cwd: workspace.root },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);

        return response;
      }

      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return response;
    },
  );

  toolSurface.register({
    server: internalTarget,
    config,
    workspaces,
    processSessions,
    viewFiles,
    uploadFiles,
  });

  if (codeModeExecutions) {
    registerCodeModeTools(registrationTarget, workspaces, codeModeExecutions);
  }

  if (config.artifactsEnabled && isArtifactDownloadSupportedPlatform()) {
    registerArtifactTools(registrationTarget, {
      config,
      workspaces,
      incomingArtifactAdapters,
    });
  }
}

function executionResponse(snapshot: ExecutionSnapshot) {
  const calls = snapshot.calls?.map(({ name, status, durationMs }) => ({
    tool: name,
    status,
    duration_ms: Math.round(durationMs),
  }));

  const structured = {
    ...snapshot,
    calls,
    value: snapshot.result ?? null,
    result: snapshot.result ?? null,
    output: snapshot.output ?? [],
  };

  return {
    content: [textBlock(JSON.stringify(structured))],
  };
}

function registerCodeModeTools(
  target: McpRegistrationTarget,
  workspaces: WorkspaceRegistry,
  executions: CodeModeExecutions,
): void {
  const yieldSchema = z.number().int().min(0).max(MAX_CODE_MODE_YIELD_MS).optional();

  target.registerTool("execute", {
    title: "Execute JavaScript",
    description: "Execute confined JavaScript using tools declared by open_workspace. If still running after the yield window, returns execution_id for poll_execution.",
    inputSchema: {
      workspace_id: z.string(),
      code: z.string().min(1),
      yield_time_ms: yieldSchema,
    },
  }, async ({ workspace_id, code, yield_time_ms }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.start(workspace_id, code, yield_time_ms));
  });
  target.registerTool("poll_execution", {
    title: "Poll JavaScript execution",
    description: "Wait for the result of an existing execute invocation without restarting its script.",
    inputSchema: {
      workspace_id: z.string(),
      execution_id: z.string(),
      yield_time_ms: yieldSchema,
    },
    annotations: { readOnlyHint: true },
  }, async ({ workspace_id, execution_id, yield_time_ms }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.poll(workspace_id, execution_id, yield_time_ms));
  });
  target.registerTool("cancel_execution", {
    title: "Cancel JavaScript execution",
    description: "Request cancellation of a running JavaScript execution and owned subprocesses.",
    inputSchema: { workspace_id: z.string(), execution_id: z.string() },
  }, async ({ workspace_id, execution_id }) => {
    await workspaces.getWorkspace(workspace_id);

    return executionResponse(await executions.cancel(workspace_id, execution_id));
  });
}

// Keep typed DTOs inside Code Mode without duplicating payloads on the MCP wire.
function withTextOnlyToolResults(server: McpRegistrationTarget): McpRegistrationTarget {
  return {
    registerTool: unsafeNarrow<McpRegistrationTarget["registerTool"]>((
      name: string,
      definition: JsonObject,
      handler: (...args: WireInput[]) => Promise<JsonObject>,
    ) => {
      const { outputSchema: _outputSchema, ...textDefinition } = definition;
      return unsafeNarrow<(...args: WireInput[]) => WireInput>(server.registerTool.bind(server))(
        name, textDefinition, async (...args: WireInput[]) => {
          const { structuredContent: _structuredContent, ...result } = await handler(...args);
          return result;
        },
      );
    }),
    registerResource: server.registerResource.bind(server),
  };
}

function withTrackedToolHandlers(
  server: McpRegistrationTarget,
  track: TrackToolActivity,
): McpRegistrationTarget {
  return {
    registerTool: ((...args: WireInput[]) => {
      const handler = unsafeNarrow<(...handlerArgs: WireInput[]) => WireInput>(args.at(-1));
      return unsafeNarrow<(...callArgs: WireInput[]) => WireInput>(server.registerTool.bind(server))(
        ...args.slice(0, -1),
        (...handlerArgs: WireInput[]) => track(() => Promise.resolve(handler(...handlerArgs))),
      );
    }) as McpRegistrationTarget["registerTool"],
    registerResource: server.registerResource.bind(server),
  };
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];

  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));

  const app = createMcpExpressApp({
    host: config.host,
    ...optionalFields(allowedHosts ? { allowedHosts } : undefined),
  });

  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);

  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "mcpishcode"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });

  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const processSessions = new ProcessSessionManager();
  const viewFiles = new ViewFileStore();
  const uploadFiles = new UploadFileStore();
  const codeModeRegistry = config.experimentalCodeMode ? new CodeModeRegistry() : undefined;
  const codeModeExecutions = codeModeRegistry ? new CodeModeExecutions(codeModeRegistry, processSessions) : undefined;
  const toolActivities = new ToolActivityTracker();
  const localAgentProviders = buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const resolveLocalAgentProviders = () => buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const compileModernSurface = (name: ToolSurfaceName) => {
    const toolSurface = getToolSurface(config.experimentalCodeMode ? "codex" : name);

    const bind = compileMcpRegistrationSurface((target) => {
      registerMcpSurface(
        target,
        config,
        toolSurface,
        workspaces,
        processSessions,
        resolveLocalAgentProviders,
        incomingArtifactAdapters,
        toolActivities.track,
        codeModeRegistry,
        codeModeExecutions,
        viewFiles,
        uploadFiles,
      );
    });

    return { toolSurface, bind };
  };

  const modernSurfaces = {
    codex: compileModernSurface("codex"),
    claude: compileModernSurface("claude"),
    gemini: compileModernSurface("gemini"),
  } satisfies Record<ToolSurfaceName, ReturnType<typeof compileModernSurface>>;

  const logMcpHandlerError = (error: Error) => logEvent(
    config.logging,
    "error",
    "mcp_handler_error",
    modernMcpAdapterErrorLogFields(error),
  );

  // An explicit tools.mode wins so existing setups keep their tools. Otherwise
  // the registered OAuth client identifies the connector, so a host keeps the
  // same tool list across requests. The User-Agent only fills in when the
  // client name and redirect hosts are unrecognised.
  const mcpHandler = createMcpHandler(async ({ authInfo, requestInfo }) => {
    const client = authInfo
      ? await oauthProvider.clientsStore.getClient(authInfo.clientId)
      : undefined;

    const { toolSurface, bind } = modernSurfaces[config.toolSurfaceOverride ?? detectToolSurface({
      clientName: client?.client_name,
      redirectUris: client?.redirect_uris.map(String),
      userAgent: requestInfo?.headers.get("user-agent") ?? undefined,
    })];

    const adapter = createModernMcpServerAdapter(
      mcpServerInfo(),
      { instructions: serverInstructions(config, toolSurface) },
    );

    bind(adapter.registrationTarget);

    return adapter.server;
  }, {
    legacy: "stateless",
    onerror: logMcpHandlerError,
  });

  const mcpNodeHandler = toNodeHandler({
    fetch: async (request, options) => nodeMcpResponse(await mcpHandler.fetch(request, options)),
  }, {
    onerror: logMcpHandlerError,
  });

  if (config.logging.trustProxy) {
    app.set("trust proxy", config.logging.trustProxy);
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    const path = requestPath(req);

    const shouldLogRequest = config.logging.requests;

    let finished = false;
    res.locals.requestId = requestId;

    if (shouldLogRequest) {
      logEvent(config.logging, "debug", "http_request_start", {
        requestId,
        method: req.method,
        path,
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    }

    res.on("finish", () => {
      finished = true;

      if (!shouldLogRequest) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    });

    res.on("close", () => {
      if (finished || !shouldLogRequest) return;
      logEvent(config.logging, "warn", "http_request_aborted", {
        requestId,
        method: req.method,
        path,
        headersSent: res.headersSent,
        ...optionalFields(res.headersSent ? { status: res.statusCode } : undefined),
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
        ...optionalFields(path === "/mcp" ? rpcRequestLogFields(req.body) : undefined),
      });
    });

    next();
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "MCPishCode",
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: "mcpishcode" });
  });

  // Unauthenticated: the random token in the URL is the credential (see view_file).
  app.get("/view/:token/:name", (req, res) => {
    const entry = viewFiles.get(req.params.token);

    if (!entry || !VIEW_FILE_NAMES.has(req.params.name)) {
      res.status(404).end();

      return;
    }

    res.set({
      "Content-Type": entry.mimeType,
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="${req.params.name}"`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(entry.bytes);
  });

  // Unauthenticated: the random token in the URL is the write capability for one path (see create_upload_url).
  app.put("/upload/:token", async (req, res) => {
    const entry = uploadFiles.get(req.params.token);

    if (!entry) {
      res.status(404).json({ ok: false, error: "Invalid or expired upload token." });

      return;
    }

    const declaredLength = Number(req.header("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > entry.maxBytes) {
      res.status(413).json({ ok: false, error: `Upload exceeds the ${entry.maxBytes} byte limit.` });

      return;
    }

    let bytes: Buffer;
    try {
      if (req.readableEnded && req.body !== undefined) {
        bytes = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body), "utf8");
        if (bytes.length > entry.maxBytes) {
          res.status(413).json({ ok: false, error: `Upload exceeds the ${entry.maxBytes} byte limit.` });

          return;
        }
      } else {
        const chunks: Buffer[] = [];
        let total = 0;

        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > entry.maxBytes) {
            res.status(413).json({ ok: false, error: `Upload exceeds the ${entry.maxBytes} byte limit.` });

            return;
          }
          chunks.push(buf);
        }

        bytes = Buffer.concat(chunks, total);
      }
    } catch (error) {
      if (!res.headersSent) {
        res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }

      return;
    }

    try {
      const written = await writeUploadedFile(entry, bytes);
      res.set({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.status(200).json({
        ok: true,
        path: written.relativePath,
        bytes: written.bytes,
        sha256: written.sha256,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("outside allowed roots") ? 403 : 400;
      res.status(status).json({ ok: false, error: message });
    }
  });

  app.all("/mcp", async (req, res) => {
    // SAFETY: The surrounding checks or construction already match this type.
    const requestId = res.locals.requestId as string | undefined;

    await new Promise<void>((resolve, reject) => {
      res.once("finish", resolve);
      res.once("close", resolve);
      bearerAuth(req, res, (error?: WireInput) => {
        if (error) reject(error);
        else resolve();
      });
    });

    // A client that disconnected mid-auth has nothing left to answer.
    if (res.headersSent || res.destroyed) return;

    if (!req.auth?.resource || !oauthProvider.isResourceAllowed(req.auth.resource)) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");

      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      protocolVersion: req.header("mcp-protocol-version"),
      mcpMethod: req.header("mcp-method"),
      mcpName: req.header("mcp-name"),
      ...rpcRequestLogFields(req.body),
    });

    if (!normalizeCachedWorkspaceArgument(req.body)) {
      // SAFETY: The surrounding checks or construction already match this type.
      const body = req.body as JsonObject;

      if (!Object.hasOwn(body, "id")) {
        res.status(202).end();

        return;
      }

      const id = isJsonString(body.id) || isJsonNumber(body.id) ? body.id : null;
      sendJsonRpcError(res, 400, -32602, "Conflicting workspaceId and workspace_id arguments", id);

      return;
    }

    try {
      await mcpNodeHandler(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });

      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closePromise: Promise<void> | undefined;

  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        try {
          await mcpHandler.close();
        } catch (error) {
          logEvent(config.logging, "warn", "mcp_handler_close_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        await codeModeExecutions?.shutdown();
        await toolActivities.waitForIdle();
        processSessions.shutdown();
        oauthProvider.close();
        workspaceStore.close?.();
      })();

      return closePromise;
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);

  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `mcpishcode listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy === true ? "enabled" : config.logging.trustProxy || "disabled"}`);

    const artifactDownloadStatus = !config.artifactsEnabled
      ? "disabled"
      : isArtifactDownloadSupportedPlatform()
        ? "enabled"
        : `unsupported on ${process.platform}`;

    console.log(`native artifact download: ${artifactDownloadStatus}`);
    console.log(`subagent providers: ${formatLocalAgentProviderStatusSummary(localAgentProviders)}`);
  });

  configureHttpServer(httpServer);

  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };

  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("mcpishcode shutdown failed", error);
      process.exit(1);
    });
  };

  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
