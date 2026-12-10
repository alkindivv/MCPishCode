import { randomBytes } from "node:crypto";

export interface EphemeralBlob {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  expiresAt: number;
}

export interface IssuedEphemeral {
  token: string;
  expiresAt: number;
  bytes: number;
}

const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 50;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 15_000;

export class EphemeralBlobStore {
  private readonly entries = new Map<string, EphemeralBlob>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.cleanupTimer = setInterval(() => this.pruneExpired(), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  issue(
    bytes: Buffer,
    mimeType: string,
    filename: string,
    ttlMs = DEFAULT_TTL_MS,
  ): IssuedEphemeral {
    if (bytes.length > MAX_BLOB_BYTES) {
      throw new Error(
        `File size (${bytes.length} bytes) exceeds ephemeral limit (${MAX_BLOB_BYTES} bytes).`,
      );
    }

    this.pruneExpired();
    if (this.entries.size >= MAX_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey) this.entries.delete(oldestKey);
    }

    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + ttlMs;
    this.entries.set(token, { bytes, mimeType, filename, expiresAt });
    return { token, expiresAt, bytes: bytes.length };
  }

  consume(token: string): EphemeralBlob | undefined {
    if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token)) return undefined;
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    this.entries.delete(token);
    if (entry.expiresAt <= Date.now()) return undefined;
    return entry;
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token);
    }
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    this.entries.clear();
  }
}
