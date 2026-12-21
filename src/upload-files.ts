import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolvePathInsideCanonicalRoot } from "./roots.js";

export interface UploadTarget {
  workspaceRoot: string;
  canonicalRoot: string;
  relativePath: string;
  absolutePath: string;
  maxBytes: number;
  expiresAt: number;
}

export interface UploadWriteResult {
  relativePath: string;
  bytes: number;
  sha256: string;
}

export const UPLOAD_FILE_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const UPLOAD_FILE_MAX_TTL_MS = 60 * 60 * 1000;
export const UPLOAD_FILE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Short-lived, target-scoped upload capability store behind `PUT /upload/:token`.
 * Each token authorizes atomic writes only to one resolved path inside its workspace.
 */
export class UploadFileStore {
  private readonly entries = new Map<string, UploadTarget>();

  constructor(
    private readonly maxEntries = 200,
    private readonly defaultTtlMs = UPLOAD_FILE_DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  create(
    target: Omit<UploadTarget, "expiresAt">,
    ttlMs = this.defaultTtlMs,
  ): { token: string; expiresAt: number } {
    this.prune();

    while (this.entries.size >= this.maxEntries && this.entries.size > 0) {
      this.entries.delete(this.entries.keys().next().value!);
    }

    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + ttlMs;
    this.entries.set(token, { ...target, expiresAt });

    return { token, expiresAt };
  }

  get(token: string): UploadTarget | undefined {
    const entry = this.entries.get(token);

    if (!entry) return undefined;

    if (entry.expiresAt <= this.now()) {
      this.entries.delete(token);

      return undefined;
    }

    return entry;
  }

  delete(token: string): void {
    this.entries.delete(token);
  }

  private prune(): void {
    const now = this.now();

    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token);
    }
  }
}

export async function writeUploadedFile(
  target: UploadTarget,
  bytes: Buffer,
): Promise<UploadWriteResult> {
  const safePath = await resolvePathInsideCanonicalRoot(
    target.relativePath,
    target.workspaceRoot,
    target.workspaceRoot,
    target.canonicalRoot,
  );

  try {
    const existing = await stat(safePath);
    if (existing.isDirectory()) {
      throw new Error(`Upload destination is a directory: ${target.relativePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }

  const parentDir = dirname(safePath);
  await mkdir(parentDir, { recursive: true });

  // Re-verify after parent creation in case a symlink appeared mid-flight.
  const verifiedPath = await resolvePathInsideCanonicalRoot(
    target.relativePath,
    target.workspaceRoot,
    target.workspaceRoot,
    target.canonicalRoot,
  );

  const tempPath = join(
    dirname(verifiedPath),
    `.mcpishcode-upload-${randomBytes(8).toString("hex")}.tmp`,
  );

  try {
    await writeFile(tempPath, bytes, { mode: 0o600 });
    await rename(tempPath, verifiedPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    relativePath: target.relativePath,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
