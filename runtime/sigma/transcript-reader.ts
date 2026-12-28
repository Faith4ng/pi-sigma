import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

export interface TranscriptEntry {
  type?: string;
  timestamp?: string;
  id?: string;
  parentId?: string | null;
  message?: any;
}

const CHUNK_BYTES = 64 * 1024;
export const TRANSCRIPT_TAIL_BYTES = CHUNK_BYTES;

/** Best-effort metadata fallback: never synchronously parse an entire session. */
export function readTranscriptTail(path: string): TranscriptEntry[] {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const bytes = Buffer.allocUnsafe(Math.min(size, TRANSCRIPT_TAIL_BYTES));
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, start + count);
      if (!n) break;
      count += n;
    }
    let tail = bytes.subarray(0, count);
    if (start > 0) {
      const boundary = tail.indexOf(10);
      if (boundary < 0) return [];
      tail = tail.subarray(boundary + 1); // Discard the possibly truncated first record.
    }
    const entries: TranscriptEntry[] = [];
    for (const line of tail.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line);
        if (value && typeof value === "object" && !Array.isArray(value)) entries.push(value);
      } catch { /* An incomplete last record is normal while streaming. */ }
    }
    return entries;
  } finally { closeSync(fd); }
}

/** Read at most one bounded chunk, never the body of a historical transcript. */
function headerMatches(path: string, sessionId: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const bytes = Buffer.allocUnsafe(CHUNK_BYTES);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, count).indexOf(10);
    if (end < 0 && count === CHUNK_BYTES) return false;
    const header = JSON.parse(bytes.subarray(0, end < 0 ? count : end).toString("utf8"));
    return header?.type === "session" && header?.id === sessionId;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function candidateGroups(sessionDir: string, sessionId: string): string[][] {
  const names = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
  const prefix = sessionId.slice(0, 8);
  return [names.filter((name) => name.includes(prefix)), names.filter((name) => !name.includes(prefix))];
}

/** Prefer id-bearing filenames; legacy names are inspected only on a miss. */
export function findSessionFile(sessionDir: string, sessionId: string): string | undefined {
  try {
    for (const group of candidateGroups(sessionDir, sessionId)) {
      for (const name of group) {
        const path = resolve(sessionDir, name);
        if (headerMatches(path, sessionId)) return path;
      }
    }
  } catch {
    // The directory may disappear while a child is being replaced.
  }
  return undefined;
}

export function newestSessionFile(sessionDir: string, sessionId: string): string | undefined {
  try {
    for (const group of candidateGroups(sessionDir, sessionId)) {
      let best: { path: string; mtime: number } | undefined;
      for (const name of group) {
        const path = resolve(sessionDir, name);
        if (!headerMatches(path, sessionId)) continue;
        try {
          const mtime = statSync(path).mtimeMs;
          if (!best || mtime > best.mtime || (mtime === best.mtime && path > best.path)) best = { path, mtime };
        } catch {
          // A file can vanish between the header read and stat.
        }
      }
      if (best) return best.path;
    }
  } catch {
    // Missing directory or no readable transcript.
  }
  return undefined;
}

function directoryStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
}

/**
 * A reader belongs to one child session. It caches path discovery and consumes
 * only appended bytes. Entries are complete JSONL records; an unfinished last
 * record (including an incomplete UTF-8 character) stays buffered as bytes.
 */
export class ChildTranscriptReader {
  private readonly sessionDir: string;
  private readonly sessionId: string;
  private path: string | undefined;
  private directory: string | undefined;
  private discovered = false;
  private lastScan = performance.now();
  private lastPreferred: string | undefined;
  private identity: string | undefined;
  private offset = 0;
  private modified = "";
  private pending = Buffer.alloc(0);
  private anchor = Buffer.alloc(0);
  private entries: TranscriptEntry[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(sessionDir: string, sessionId: string, initialPath?: string) {
    this.sessionDir = sessionDir;
    this.sessionId = sessionId;
    this.path = initialPath ? resolve(initialPath) : undefined;
    this.lastPreferred = this.path;
  }

  read(preferredPath?: string): Promise<{ path: string | undefined; entries: TranscriptEntry[] }> {
    const result = this.queue.then(() => this.readNext(preferredPath));
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private reset(path: string | undefined): void {
    this.path = path;
    this.identity = undefined;
    this.offset = 0;
    this.modified = "";
    this.pending = Buffer.alloc(0);
    this.anchor = Buffer.alloc(0);
    this.entries = [];
  }

  private async readNext(preferredPath?: string, recover = true): Promise<{ path: string | undefined; entries: TranscriptEntry[] }> {
    const directory = directoryStamp(this.sessionDir);
    let path = this.path;
    let selectedPreferred = false;
    if (preferredPath && resolve(preferredPath) !== this.lastPreferred && headerMatches(preferredPath, this.sessionId)) {
      path = resolve(preferredPath);
      this.lastPreferred = path;
      selectedPreferred = true;
      this.lastScan = performance.now();
    }
    let missing = false;
    if (path) {
      try { statSync(path); } catch { missing = true; }
    }
    const now = performance.now();
    if (!selectedPreferred && (!path || missing || (this.discovered && directory !== this.directory) || now - this.lastScan >= 1000)) {
      const newest = newestSessionFile(this.sessionDir, this.sessionId);
      if (newest || missing) path = newest;
      this.lastScan = now;
    }
    this.directory = directory;
    this.discovered = true;
    if (path !== this.path) this.reset(path);
    if (!path) return { path: undefined, entries: [] };

    let file;
    try {
      file = await open(path, "r");
      const stat = await file.stat({ bigint: true });
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
      const modified = `${stat.mtimeNs}:${stat.ctimeNs}`;
      const size = Number(stat.size);
      let rebuild = identity !== this.identity || size < this.offset
        || (size === this.offset && modified !== this.modified);
      // Detect a truncate-and-rewrite that already grew beyond the old offset.
      // A normal append rereads at most 64 boundary bytes, never old records.
      if (!rebuild && (size > this.offset || modified !== this.modified) && this.anchor.length) {
        const check = Buffer.allocUnsafe(this.anchor.length);
        const { bytesRead } = await file.read(check, 0, check.length, this.offset - check.length);
        rebuild = bytesRead !== check.length || !check.equals(this.anchor);
      }
      if (rebuild) {
        if (!headerMatches(path, this.sessionId)) {
          const fallback = recover ? newestSessionFile(this.sessionDir, this.sessionId) : undefined;
          this.reset(fallback);
          if (fallback && fallback !== path) return this.readNext(undefined, false);
          return { path: undefined, entries: [] };
        }
        this.reset(path);
        this.identity = identity;
      }
      const bytes = Buffer.allocUnsafe(CHUNK_BYTES);
      while (this.offset < size) {
        const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, size - this.offset), this.offset);
        if (!bytesRead) break;
        const block = bytes.subarray(0, bytesRead);
        const combined = this.pending.length ? Buffer.concat([this.pending, block]) : block;
        let start = 0;
        for (let end = combined.indexOf(10); end >= 0; end = combined.indexOf(10, start)) {
          const line = combined.subarray(start, end).toString("utf8").trim();
          if (line) {
            try {
              const entry = JSON.parse(line);
              if (entry && typeof entry === "object" && !Array.isArray(entry)) this.entries.push(entry);
            } catch {
              // Malformed complete records do not poison later valid lines.
            }
          }
          start = end + 1;
        }
        this.pending = Buffer.from(combined.subarray(start));
        this.anchor = Buffer.from(Buffer.concat([this.anchor, block]).subarray(-64));
        this.offset += bytesRead;
      }
      this.modified = modified;
      return { path, entries: this.entries.slice() };
    } catch {
      this.reset(undefined);
      this.discovered = false;
      return { path: undefined, entries: [] };
    } finally {
      await file?.close();
    }
  }
}
