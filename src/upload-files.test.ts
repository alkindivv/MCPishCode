import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UPLOAD_FILE_MAX_BYTES, UploadFileStore, writeUploadedFile } from "./upload-files.js";

test("an upload token stays valid until its TTL expires", () => {
  let clock = 0;
  const store = new UploadFileStore(10, 100, () => clock);
  const { token, expiresAt } = store.create({
    workspaceRoot: "/tmp/ws",
    canonicalRoot: "/tmp/ws",
    relativePath: "out.txt",
    absolutePath: "/tmp/ws/out.txt",
    maxBytes: UPLOAD_FILE_MAX_BYTES,
  });

  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expiresAt, 100);
  assert.equal(store.get(token)?.relativePath, "out.txt");
  clock = 99;
  assert.ok(store.get(token));
  clock = 100;
  assert.equal(store.get(token), undefined);
  assert.equal(store.get("unknown"), undefined);
});

test("the upload token store evicts the oldest entry when full", () => {
  const store = new UploadFileStore(2, 1000);
  const base = {
    workspaceRoot: "/tmp/ws",
    canonicalRoot: "/tmp/ws",
    relativePath: "a.txt",
    absolutePath: "/tmp/ws/a.txt",
    maxBytes: UPLOAD_FILE_MAX_BYTES,
  };
  const first = store.create(base).token;
  const second = store.create({ ...base, relativePath: "b.txt" }).token;
  const third = store.create({ ...base, relativePath: "c.txt" }).token;

  assert.equal(store.get(first), undefined);
  assert.ok(store.get(second));
  assert.ok(store.get(third));
});

test("writeUploadedFile creates nested directories, writes atomically, and blocks symlink escapes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "upload-files-test-"));
  const ws = join(root, "ws");
  const outside = join(root, "outside");
  await mkdir(ws);
  await mkdir(outside);
  const canonicalRoot = await realpath(ws);
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await writeUploadedFile(
    {
      workspaceRoot: ws,
      canonicalRoot,
      relativePath: ".runs/r1/slug/slug.txt",
      absolutePath: join(canonicalRoot, ".runs/r1/slug/slug.txt"),
      maxBytes: UPLOAD_FILE_MAX_BYTES,
      expiresAt: Date.now() + 60_000,
    },
    Buffer.from("Pasal 1\nHalo Indonesia\n", "utf8"),
  );

  assert.equal(result.relativePath, ".runs/r1/slug/slug.txt");
  assert.equal(result.bytes, Buffer.byteLength("Pasal 1\nHalo Indonesia\n", "utf8"));
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.equal(await readFile(join(ws, ".runs/r1/slug/slug.txt"), "utf8"), "Pasal 1\nHalo Indonesia\n");

  await symlink(outside, join(ws, "escape"));
  await assert.rejects(
    writeUploadedFile(
      {
        workspaceRoot: ws,
        canonicalRoot,
        relativePath: "escape/pwn.txt",
        absolutePath: join(canonicalRoot, "escape/pwn.txt"),
        maxBytes: UPLOAD_FILE_MAX_BYTES,
        expiresAt: Date.now() + 60_000,
      },
      Buffer.from("nope"),
    ),
    /outside allowed roots/,
  );
});
