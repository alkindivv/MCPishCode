import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import * as z from "zod/v4";
import { readFileTool } from "../pi-tools.js";
import { VIEW_FILE_MAX_BYTES } from "../view-files.js";
import { registerClaudeMutationTools } from "./claude.js";
import { registerCodexTools } from "./codex.js";
import {
  toolNames,
  workspaceIdDescription,
  type ToolInstructionContext,
  type ToolRegistrationContext,
} from "./types.js";
import { contentText, logToolCall, textBlock } from "./shared.js";

const GEMINI_INSTRUCTIONS = `Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope. Use read or read_files to inspect files, edit, apply_patch or write to change them, and exec_command with write_stdin to run commands. For a PDF or image, call view_file, then open the returned URL with your own browsing/URL tool and read it directly; never open it with code execution.`;

export function geminiInstructions({ agents, skills }: ToolInstructionContext): string {
  return `${agents}${skills}${GEMINI_INSTRUCTIONS}`;
}

// The URL name and Content-Disposition are fixed ASCII; the user's file name never leaves the server.
const VIEWABLE_TYPES: Readonly<Record<string, { mimeType: string; name: string }>> = {
  ".pdf": { mimeType: "application/pdf", name: "document.pdf" },
  ".png": { mimeType: "image/png", name: "image.png" },
  ".jpg": { mimeType: "image/jpeg", name: "image.jpg" },
  ".jpeg": { mimeType: "image/jpeg", name: "image.jpeg" },
  ".webp": { mimeType: "image/webp", name: "image.webp" },
};

export const VIEW_FILE_NAMES: ReadonlySet<string> = new Set(
  Object.values(VIEWABLE_TYPES).map((type) => type.name),
);

export function registerGeminiTools(context: ToolRegistrationContext): void {
  registerClaudeMutationTools(context);
  registerCodexTools(context);
  registerReadFilesTool(context);
  registerViewFileTool(context);
}

function registerReadFilesTool({ server, config, workspaces }: ToolRegistrationContext): void {
  server.registerTool(
    "read_files",
    {
      title: "Read files",
      description: "Read up to 10 text files in a workspace in one call. A file that cannot be read is reported inline.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        paths: z
          .array(z.string())
          .min(1)
          .max(10)
          .describe("File paths relative to the workspace root, or skill paths returned by open_workspace."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id, paths }) => {
      const startedAt = performance.now();
      const workspace = await workspaces.getWorkspace(workspace_id);

      const content = await Promise.all(paths.map(async (path) => {
        try {
          const readPath = await workspaces.resolveReadPath(workspace, path);
          const response = await readFileTool({ path: readPath.absolutePath }, { cwd: workspace.root });
          const text = contentText(response.content);

          return textBlock(`--- ${path} ---\n${response.isError ? `Error: ${text}` : text}`);
        } catch (error) {
          return textBlock(`--- ${path} ---\nError: ${error instanceof Error ? error.message : String(error)}`);
        }
      }));

      logToolCall(config, {
        tool: "read_files",
        workspaceId: workspace_id,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return { content };
    },
  );
}

function registerViewFileTool({ server, config, workspaces, viewFiles }: ToolRegistrationContext): void {
  server.registerTool(
    "view_file",
    {
      title: "View file",
      description:
        "Get a short-lived URL for a PDF or image (png, jpg, webp) in a workspace. Open the URL with your own browsing/URL tool, not code execution, to read the file directly.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z.string().describe("PDF or image path, relative to the workspace root."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id, path }) => {
      const startedAt = performance.now();
      const workspace = await workspaces.getWorkspace(workspace_id);
      const absolutePath = await workspaces.resolvePath(workspace, path);
      const type = VIEWABLE_TYPES[extname(absolutePath).toLowerCase()];

      const fail = (message: string) => {
        logToolCall(config, {
          tool: "view_file",
          workspaceId: workspace_id,
          path,
          success: false,
          durationMs: Math.round(performance.now() - startedAt),
          error: message,
        });

        return { content: [textBlock(message)], isError: true };
      };

      if (!type) return fail(`view_file supports only .pdf, .png, .jpg, .jpeg and .webp files: ${path}`);

      const stats = await stat(absolutePath);

      if (!stats.isFile()) return fail(`Not a file: ${path}`);

      if (stats.size > VIEW_FILE_MAX_BYTES) {
        return fail(`File is larger than the 50 MiB view_file limit: ${path}`);
      }

      const token = viewFiles.put(await readFile(absolutePath), type.mimeType);
      const url = `${config.publicBaseUrl.replace(/\/+$/, "")}/view/${token}/${type.name}`;
      const kind = type.mimeType === "application/pdf" ? "PDF document" : "image";

      logToolCall(config, {
        tool: "view_file",
        workspaceId: workspace_id,
        path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [
          textBlock(`Open this ${kind} with your own browsing/URL tool (not code execution) and read it directly: ${url}`),
        ],
      };
    },
  );
}
