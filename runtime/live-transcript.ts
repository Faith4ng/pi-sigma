import { open, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { TaskRecord } from "./types.ts";

/** Display-only budget. Authoritative supervision/report extraction is separate. */
export const LIVE_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;

export interface LiveTranscriptSnapshot {
  path?: string;
  text: string;
  truncated: boolean;
}

export function liveTranscriptKey(task: TaskRecord): string {
  const attempt = task.attempts.at(-1);
  return JSON.stringify([task.taskId, attempt?.attemptId, attempt?.sessionId, attempt?.sessionPath, task.childSessionPath]);
}

async function exists(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  try { return (await stat(path)).isFile(); } catch { return false; }
}

async function headerMatches(path: string, sessionId: string): Promise<boolean> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, "r");
    const bytes = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, bytesRead).indexOf(10);
    if (end < 0 && bytesRead === HEADER_BYTES) return false;
    const header = JSON.parse(bytes.subarray(0, end < 0 ? bytesRead : end).toString("utf8"));
    return header?.type === "session" && header?.id === sessionId;
  } catch { return false; }
  finally { await file?.close(); }
}

async function resolveSession(task: TaskRecord, sessionDir: string, cached?: string, discover = true): Promise<{ path?: string; current: boolean }> {
  const attempt = task.attempts.at(-1);
  if (await exists(attempt?.sessionPath)) return { path: attempt!.sessionPath, current: true };
  if (await exists(cached)) return { path: cached, current: true };
  if (discover && attempt?.sessionId) {
    try {
      const names = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl"));
      const prefix = attempt.sessionId.slice(0, 8);
      for (const group of [names.filter((name) => name.includes(prefix)), names.filter((name) => !name.includes(prefix))]) {
        for (const name of group) {
          const path = resolve(sessionDir, name);
          if (await headerMatches(path, attempt.sessionId)) return { path, current: true };
        }
      }
    } catch { /* Directory creation and child replacement can race a refresh. */ }
  }
  return { path: await exists(task.childSessionPath) ? task.childSessionPath : undefined, current: false };
}

export async function liveTaskSessionPath(task: TaskRecord, sessionDir: string): Promise<string | undefined> {
  return (await resolveSession(task, sessionDir)).path;
}

/** One selected view: async discovery, bounded tail reads, unchanged-file cache. */
export class LiveTranscriptReader {
  private readonly sessionDir: string;
  private selection?: { key: string; currentPath?: string; nextDiscovery: number };
  private stamp?: string;
  private snapshot: LiveTranscriptSnapshot = { text: "", truncated: false };

  constructor(sessionDir: string) { this.sessionDir = sessionDir; }

  async read(task: TaskRecord): Promise<LiveTranscriptSnapshot> {
    const key = liveTranscriptKey(task);
    if (this.selection?.key !== key) this.selection = { key, nextDiscovery: 0 };
    const selection = this.selection;
    const now = performance.now();
    const discover = now >= selection.nextDiscovery;
    const target = await resolveSession(task, this.sessionDir, selection.currentPath, discover);
    if (discover) selection.nextDiscovery = now + 1000;
    selection.currentPath = target.current ? target.path : undefined;
    return this.readPath(target.path);
  }

  async readPath(path: string | undefined): Promise<LiveTranscriptSnapshot> {
    if (!path) return this.reset();
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await open(path, "r");
      const info = await file.stat({ bigint: true });
      const stamp = `${path}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      if (stamp === this.stamp) return this.snapshot;
      const size = Number(info.size);
      const start = Math.max(0, size - LIVE_TRANSCRIPT_BYTES);
      const bytes = Buffer.allocUnsafe(Math.min(size, LIVE_TRANSCRIPT_BYTES));
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, start + count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      let tail = bytes.subarray(0, count);
      if (start > 0) {
        const end = tail.indexOf(10);
        // Never parse a partial first JSON record or split UTF-8 character.
        tail = end < 0 ? Buffer.alloc(0) : tail.subarray(end + 1);
      }
      this.stamp = stamp;
      this.snapshot = { path, text: tail.toString("utf8"), truncated: start > 0 };
      return this.snapshot;
    } catch { return this.reset(); }
    finally { await file?.close(); }
  }

  private reset(): LiveTranscriptSnapshot {
    this.stamp = undefined;
    this.snapshot = { text: "", truncated: false };
    return this.snapshot;
  }
}
