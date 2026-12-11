import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../config.js";
import { isJsonString } from "../json-value.js";
import { SqliteOAuthStore } from "../oauth-store.js";
import { createServer } from "../server.js";
import { defaultDevspaceConfig } from "../config-schema.js";
import { writeDevspaceConfig } from "../user-config.js";
import { VIEW_FILE_MAX_BYTES, VIEW_FILE_TTL_MS } from "../view-files.js";

const PUBLIC_BASE = "https://agent.example.com";
const GEMINI_TOOLS = [
  "open_workspace", "read", "write", "edit", "apply_patch", "exec_command", "write_stdin", "read_files", "view_file",
];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

type Client = { client_name?: string; redirect_uris: string[] };
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

async function start(t: TestContext, options: { client?: Client; mode?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "gemini-http-"));
  const ws = join(root, "ws");
  await mkdir(ws);
  await writeFile(join(root, "secret.txt"), "outside");
  await writeFile(join(root, "secret.png"), PNG);

  // test-support/config.ts writes `ui` and `subagents` keys the schema rejects, so write the config directly.
  const defaults = defaultDevspaceConfig();
  const env = { DEVSPACE_CONFIG_DIR: join(root, "config"), DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough" };
  writeDevspaceConfig({
    ...defaults,
    server: { ...defaults.server, publicBaseUrl: PUBLIC_BASE },
    storage: { ...defaults.storage, stateDir: join(root, "state") },
    workspaces: { ...defaults.workspaces, allowedRoots: [ws] },
    oauth: { ...defaults.oauth, allowedRedirectHosts: ["oauth-redirect.googleusercontent.com", "chatgpt.com", "client.example"] },
    logging: { ...defaults.logging, level: "silent" },
    tools: { ...defaults.tools, ...(options.mode ? { mode: options.mode as "gemini" } : {}) },
  }, env);
  const config = loadConfig(env);

  const store = new SqliteOAuthStore(config.stateDir);
  const client = store.registerClient(
    options.client ?? { client_name: "Google", redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/x"] },
    config.oauth.allowedRedirectHosts,
  );
  const bearer = "gemini-test-token";
  store.saveAccessToken(createHash("sha256").update(bearer).digest("base64url"), {
    clientId: client.client_id, scopes: config.oauth.scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: `${PUBLIC_BASE}/mcp`,
  });
  store.close();

  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));
  const base = `http://127.0.0.1:${address.port}`;

  let id = 0;
  const rpc = async (method: string, params: object, userAgent = "test") => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const json = text.trimStart().startsWith("{")
      ? text
      : text.split(/\r?\n/).filter((line) => line.startsWith("data: ")).at(-1)!.slice(6);
    return JSON.parse(json).result;
  };

  const call = async (name: string, args: object): Promise<ToolResult> => rpc("tools/call", { name, arguments: args });
  const listTools = async (userAgent?: string): Promise<string[]> =>
    (await rpc("tools/list", {}, userAgent)).tools.map((tool: { name: string }) => tool.name);

  const openWorkspace = async () => {
    const text = (await call("open_workspace", { path: ws })).content.map((block) => block.text).join("\n");
    return /workspace (\S+?)\.?$/m.exec(text)![1]!;
  };

  // view_file returns a public URL; fetch its path from the local listener.
  const fetchView = (url: string) => fetch(`${base}${new URL(url).pathname}`);
  const viewUrl = (result: ToolResult) => /https:\/\/\S+\/view\/\S+/.exec(result.content[0]!.text)![0];

  return { root, ws, call, listTools, openWorkspace, fetchView, viewUrl };
}

test("a Gemini OAuth client gets exactly the gemini tool list", async (t) => {
  const { listTools } = await start(t);
  assert.deepEqual((await listTools()).sort(), [...GEMINI_TOOLS].sort());
});

test("a Google redirect host or User-Agent selects the gemini tools", async (t) => {
  const byRedirect = await start(t, {
    client: { client_name: "Acme", redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/x"] },
  });
  assert.deepEqual((await byRedirect.listTools()).sort(), [...GEMINI_TOOLS].sort());

  const byAgent = await start(t, { client: { client_name: "Acme", redirect_uris: ["https://client.example/cb"] } });
  assert.deepEqual((await byAgent.listTools("Google")).sort(), [...GEMINI_TOOLS].sort());
  assert.notDeepEqual((await byAgent.listTools("curl/8")).sort(), [...GEMINI_TOOLS].sort());
});

test("tools.mode gemini forces the gemini tools for any client", async (t) => {
  const { listTools } = await start(t, {
    mode: "gemini",
    client: { client_name: "Acme", redirect_uris: ["https://chatgpt.com/cb"] },
  });
  assert.deepEqual((await listTools("curl/8")).sort(), [...GEMINI_TOOLS].sort());
});

test("a view_file URL serves the exact bytes, reusable, with safe headers", async (t) => {
  const { ws, call, openWorkspace, fetchView, viewUrl } = await start(t);
  await writeFile(join(ws, "pic.png"), PNG);
  const result = await call("view_file", { workspace_id: await openWorkspace(), path: "pic.png" });

  assert.equal(result.isError, undefined, result.content[0]!.text);
  const url = viewUrl(result);
  assert.ok(url.startsWith(`${PUBLIC_BASE}/view/`));
  assert.match(url, /\/image\.png$/);

  for (let i = 0; i < 2; i++) {
    const response = await fetchView(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  }

  const token = new URL(url).pathname.split("/")[2];
  assert.equal((await fetchView(`${PUBLIC_BASE}/view/${token}/evil.html`)).status, 404);
  assert.equal((await fetchView(`${PUBLIC_BASE}/view/${"A".repeat(43)}/image.png`)).status, 404);
});

test("a view_file URL stops working after its TTL", async (t) => {
  // Mock only Date before the server builds its store, so the store's clock is controllable.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { ws, call, openWorkspace, fetchView, viewUrl } = await start(t);
  await writeFile(join(ws, "pic.png"), PNG);
  const url = viewUrl(await call("view_file", { workspace_id: await openWorkspace(), path: "pic.png" }));

  assert.equal((await fetchView(url)).status, 200);
  t.mock.timers.setTime(Date.now() + VIEW_FILE_TTL_MS);
  assert.equal((await fetchView(url)).status, 404);
});

test("view_file rejects paths outside the workspace, symlink escapes, other types and oversized files", async (t) => {
  const { root, ws, call, openWorkspace } = await start(t);
  const workspace_id = await openWorkspace();
  await symlink(join(root, "secret.png"), join(ws, "link.png"));
  await writeFile(join(ws, "notes.txt"), "hi");
  const big = await open(join(ws, "big.png"), "w");
  await big.truncate(VIEW_FILE_MAX_BYTES + 1); // sparse
  await big.close();

  const rejected = async (path: string) => {
    const result = await call("view_file", { workspace_id, path });
    assert.equal(result.isError, true, `${path}: ${result.content[0]?.text}`);
    assert.doesNotMatch(result.content[0]!.text, /\/view\//);
    return result.content[0]!.text;
  };

  await rejected("../secret.png");
  await rejected(join(root, "secret.png"));
  await rejected("link.png");
  assert.match(await rejected("notes.txt"), /supports only/);
  assert.match(await rejected("big.png"), /50 MiB/);
});

test("read_files returns files in request order and reports failures inline", async (t) => {
  const { ws, call, openWorkspace } = await start(t);
  await writeFile(join(ws, "a.txt"), "alpha");
  await writeFile(join(ws, "b.txt"), "beta");

  const result = await call("read_files", {
    workspace_id: await openWorkspace(),
    paths: ["b.txt", "missing.txt", "../secret.txt", "a.txt"],
  });
  const blocks = result.content.map((block) => block.text);

  assert.equal(result.isError, undefined);
  assert.deepEqual(blocks.map((text) => text.split("\n")[0]), [
    "--- b.txt ---", "--- missing.txt ---", "--- ../secret.txt ---", "--- a.txt ---",
  ]);
  assert.match(blocks[0]!, /beta/);
  assert.match(blocks[1]!, /Error:/);
  assert.match(blocks[2]!, /Error:/);
  assert.doesNotMatch(blocks[2]!, /outside$/m);
  assert.match(blocks[3]!, /alpha/);
});
