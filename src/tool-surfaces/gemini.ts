import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { PDFDocument } from "pdf-lib";
import * as z from "zod/v4";
import { readFileTool } from "../pi-tools.js";
import { VIEW_FILE_MAX_BYTES } from "../view-files.js";
import {
  UPLOAD_FILE_DEFAULT_TTL_MS,
  UPLOAD_FILE_MAX_BYTES,
  UPLOAD_FILE_MAX_TTL_MS,
  UploadFileStore,
} from "../upload-files.js";
import { registerClaudeMutationTools } from "./claude.js";
import { registerCodexTools } from "./codex.js";
import {
  WRITE_TOOL_ANNOTATIONS,
  toolNames,
  workspaceIdDescription,
  type ToolInstructionContext,
  type ToolRegistrationContext,
} from "./types.js";
import { contentText, logToolCall, textBlock } from "./shared.js";

const GEMINI_INSTRUCTIONS = `Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope. Use read or read_files to inspect files, edit, apply_patch or write to change them, and exec_command with write_stdin to run commands. For a PDF or image, call view_file, then open the returned URL with your own browsing/URL tool and read it directly; never open it with code execution. For a long PDF, pass view_file pages (e.g. "1-5") instead of splitting the file with code.`;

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
  registerCreateUploadUrlTool(context);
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
        "Get a short-lived URL for a PDF or image (png, jpg, webp) in a workspace. Open the URL with your own browsing/URL tool, not code execution, to read the file directly. For a long PDF, pass pages (e.g. \"1-5\") instead of splitting the file with code.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z.string().describe("PDF or image path, relative to the workspace root."),
        pages: z.string().optional().describe('PDF only: 1-based inclusive page range, "N" or "N-M".'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id, path, pages }) => {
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

      const isPdf = type.mimeType === "application/pdf";

      if (pages !== undefined && !isPdf) return fail(`pages is supported only for PDF files: ${path}`);

      const range = pages === undefined ? undefined : /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(pages);

      if (pages !== undefined && !range) return fail(`pages must be "N" or "N-M" (1-based): ${pages}`);

      let bytes = await readFile(absolutePath);
      let pageNote = "";

      if (isPdf) {
        const source = await PDFDocument.load(bytes).catch(() => undefined);

        if (range) {
          if (!source) return fail(`Cannot read this PDF to select pages (it may be encrypted or damaged): ${path}`);

          const total = source.getPageCount();
          const first = Number(range[1]);
          const last = range[2] === undefined ? first : Number(range[2]);

          if (first < 1 || first > last) return fail(`Invalid page range ${pages}: start must be at least 1 and not after end.`);
          if (last > total) return fail(`Page range ${pages} is out of range: the document has ${total} pages.`);

          const subset = await PDFDocument.create();
          const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);

          for (const page of await subset.copyPages(source, indices)) subset.addPage(page);

          bytes = Buffer.from(await subset.save());
          pageNote = ` (${first === last ? `page ${first}` : `pages ${first}-${last}`} of ${total})`;
        } else if (source) {
          pageNote = ` (${source.getPageCount()} pages)`;
        }
      }

      const token = viewFiles.put(bytes, type.mimeType);
      const url = `${config.publicBaseUrl.replace(/\/+$/, "")}/view/${token}/${type.name}`;
      const kind = isPdf ? `PDF document${pageNote}` : "image";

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

function registerCreateUploadUrlTool({
  server,
  config,
  workspaces,
  uploadFiles = new UploadFileStore(),
}: ToolRegistrationContext): void {
  server.registerTool(
    "create_upload_url",
    {
      title: "Create upload URL",
      description:
        "Create a short-lived HTTP PUT URL that lets a sandbox or worker upload a file directly to one relative destination path in a workspace without base64 or chat round-trips.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z.string().describe("Destination file path relative to the workspace root. Parent directories are created on upload."),
        ttl_minutes: z
          .number()
          .int()
          .min(1)
          .max(UPLOAD_FILE_MAX_TTL_MS / 60_000)
          .optional()
          .describe("Optional URL lifetime in minutes (1-60, default 15)."),
      },
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, path, ttl_minutes }) => {
      const startedAt = performance.now();
      const workspace = await workspaces.getWorkspace(workspace_id);

      const fail = (message: string) => {
        logToolCall(config, {
          tool: "create_upload_url",
          workspaceId: workspace_id,
          path,
          success: false,
          durationMs: Math.round(performance.now() - startedAt),
          error: message,
        });

        return { content: [textBlock(message)], isError: true };
      };

      if (!path.trim()) return fail("Destination path must not be empty.");

      let absolutePath: string;
      try {
        absolutePath = await workspaces.resolvePath(workspace, path);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }

      if (absolutePath === workspace.canonicalRoot) {
        return fail(`Upload destination must be a file path, not the workspace root: ${path}`);
      }

      try {
        const existing = await stat(absolutePath);
        if (existing.isDirectory()) return fail(`Upload destination is a directory: ${path}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }

      const ttlMs = ttl_minutes === undefined ? UPLOAD_FILE_DEFAULT_TTL_MS : ttl_minutes * 60_000;
      const { token } = uploadFiles.create(
        {
          workspaceRoot: workspace.root,
          canonicalRoot: workspace.canonicalRoot,
          relativePath: path,
          absolutePath,
          maxBytes: UPLOAD_FILE_MAX_BYTES,
        },
        ttlMs,
      );

      const url = `${config.publicBaseUrl.replace(/\/+$/, "")}/upload/${token}`;
      const minutes = Math.round(ttlMs / 60_000);

      logToolCall(config, {
        tool: "create_upload_url",
        workspaceId: workspace_id,
        path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [
          textBlock(
            `Upload URL (valid ${minutes}m, max 50 MiB) for ${path}: ${url}\nUpload with: curl -fsS -X PUT -H "Content-Type: application/octet-stream" --data-binary @<local_file> "${url}"`,
          ),
        ],
      };
    },
  );
}
