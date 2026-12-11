import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { unsafeNarrow } from "../unsafe-narrow.js";
import { ViewFileStore } from "../view-files.js";
import { registerGeminiTools } from "./gemini.js";

type ViewFileResult = { content: Array<{ text: string }>; isError?: boolean };
type ViewFile = (args: { workspace_id: string; path: string; pages?: string }) => Promise<ViewFileResult>;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "view-file-"));
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 4; i++) pdf.addPage();
  await writeFile(join(dir, "doc.pdf"), await pdf.save());
  await writeFile(join(dir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const handlers = new Map<string, ViewFile>();
  const viewFiles = new ViewFileStore();
  registerGeminiTools(unsafeNarrow({
    server: {
      registerTool: (name: string, _config: unknown, handler: ViewFile) => handlers.set(name, handler),
      registerResource: () => undefined,
    },
    config: { publicBaseUrl: "https://example.test", logging: { toolCalls: false } },
    workspaces: {
      getWorkspace: async () => ({}),
      resolvePath: async (_workspace: unknown, path: string) => join(dir, path),
    },
    processSessions: {},
    viewFiles,
  }));

  const viewFile = (path: string, pages?: string) => handlers.get("view_file")!({ workspace_id: "w", path, pages });
  const fetchBytes = (result: ViewFileResult) => {
    const token = /\/view\/([^/]+)\//.exec(result.content[0]!.text)![1]!;
    return viewFiles.get(token)!.bytes;
  };

  return { viewFile, fetchBytes };
}

test("view_file serves only the requested PDF pages", async () => {
  const { viewFile, fetchBytes } = await setup();
  const result = await viewFile("doc.pdf", "2-3");

  assert.equal(result.isError, undefined);
  assert.match(result.content[0]!.text, /pages 2-3 of 4/);
  assert.equal((await PDFDocument.load(fetchBytes(result))).getPageCount(), 2);
});

test("view_file of a whole PDF states its page count", async () => {
  const { viewFile, fetchBytes } = await setup();
  const result = await viewFile("doc.pdf");

  assert.match(result.content[0]!.text, /4 pages/);
  assert.equal((await PDFDocument.load(fetchBytes(result))).getPageCount(), 4);
});

test("view_file rejects bad page ranges and pages on images", async () => {
  const { viewFile } = await setup();

  const outOfRange = await viewFile("doc.pdf", "3-9");
  assert.equal(outOfRange.isError, true);
  assert.match(outOfRange.content[0]!.text, /has 4 pages/);

  for (const pages of ["0", "3-2", "two", "1,2"]) {
    assert.equal((await viewFile("doc.pdf", pages)).isError, true, pages);
  }

  const png = await viewFile("pic.png", "1");
  assert.equal(png.isError, true);
  assert.match(png.content[0]!.text, /only for PDF/);
});
