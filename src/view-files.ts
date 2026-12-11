import { randomBytes } from "node:crypto";

export interface ViewFileEntry {
  bytes: Buffer;
  mimeType: string;
  expiresAt: number;
}

export const VIEW_FILE_TTL_MS = 5 * 60 * 1000;
export const VIEW_FILE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Short-lived, multi-use byte store behind `GET /view/:token/:name`. The token
 * is the only credential, so it is 32 random bytes and never logged.
 */
export class ViewFileStore {
  private readonly entries = new Map<string, ViewFileEntry>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 50,
    private readonly maxTotalBytes = 200 * 1024 * 1024,
    private readonly ttlMs = VIEW_FILE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  put(bytes: Buffer, mimeType: string): string {
    this.prune();

    // Map iteration order is insertion order, so the first key is the oldest.
    while (
      this.entries.size > 0
      && (this.entries.size >= this.maxEntries || this.totalBytes + bytes.length > this.maxTotalBytes)
    ) {
      this.delete(this.entries.keys().next().value!);
    }

    const token = randomBytes(32).toString("base64url");
    this.entries.set(token, { bytes, mimeType, expiresAt: this.now() + this.ttlMs });
    this.totalBytes += bytes.length;

    return token;
  }

  get(token: string): ViewFileEntry | undefined {
    const entry = this.entries.get(token);

    if (!entry) return undefined;

    if (entry.expiresAt <= this.now()) {
      this.delete(token);

      return undefined;
    }

    return entry;
  }

  private prune(): void {
    const now = this.now();

    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(token);
    }
  }

  private delete(token: string): void {
    const entry = this.entries.get(token);

    if (!entry) return;

    this.totalBytes -= entry.bytes.length;
    this.entries.delete(token);
  }
}
