import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getAgentDir, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { canonicalExistingAncestor } from "./path-policy.ts";
import type { TaskRecord } from "./types.ts";

const SESSION_LOAD_CONCURRENCY = 16;

interface CachedSessionInfo {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  info: SessionInfo;
}

const sessionInfoCache = new Map<string, CachedSessionInfo>();
const scanInFlight = new Map<string, Promise<SessionInfo[]>>();

export interface SessionRow {
  path: string;
  resolvedPath: string;
  id: string;
  cwd: string;
  name?: string;
  title: string;
  firstMessage: string;
  created: Date;
  modified: Date;
  messageCount: number;
  parentPath?: string;
  children: SessionRow[];
  managedTask?: TaskRecord;
  orphanedParent: boolean;
}

export interface SessionForest {
  roots: SessionRow[];
  rows: SessionRow[];
}

export async function loadSessionForest(tasks: readonly TaskRecord[] = [], sessionDir?: string): Promise<SessionForest> {
  const sessions = await listSessionInfosIncrementally(sessionDir);

  const sessionPathById = new Map(sessions.map((session) => [session.id, resolve(session.path)]));
  const taskBySession = new Map<string, TaskRecord>();
  for (const task of tasks) {
    for (const attempt of task.attempts) {
      const path = attempt.sessionPath ?? sessionPathById.get(attempt.sessionId);
      if (path) taskBySession.set(canonicalSessionPath(path), task);
    }
    const childPath = task.childSessionPath ?? (task.childSessionId ? sessionPathById.get(task.childSessionId) : undefined);
    if (childPath) taskBySession.set(canonicalSessionPath(childPath), task);
  }

  const rows: SessionRow[] = sessions.map((info): SessionRow => {
    const path = resolve(info.path);
    const resolvedPath = canonicalSessionPath(path);
    const managedTask = taskBySession.get(resolvedPath);
    return {
      path,
      resolvedPath,
      id: info.id,
      cwd: info.cwd,
      name: info.name,
      title: managedTask
        ? `${managedTask.role}: ${managedTask.taskTitle}`
        : (sanitizeTitle(info.name ?? info.firstMessage) || "Unnamed session"),
      firstMessage: info.firstMessage,
      created: info.created,
      modified: info.modified,
      messageCount: info.messageCount,
      parentPath: info.parentSessionPath ? canonicalSessionPath(info.parentSessionPath) : undefined,
      children: [],
      managedTask,
      orphanedParent: false,
    };
  });

  const byPath = new Map(rows.map((row) => [row.resolvedPath, row]));
  const roots: SessionRow[] = [];
  for (const row of rows) {
    const parent = row.parentPath ? byPath.get(row.parentPath) : undefined;
    if (parent && parent !== row) parent.children.push(row);
    else {
      row.orphanedParent = Boolean(row.parentPath);
      roots.push(row);
    }
  }

  const sortRows = (items: SessionRow[]) => {
    items.sort((a, b) => b.modified.getTime() - a.modified.getTime());
    for (const item of items) sortRows(item.children);
  };
  sortRows(roots);
  return { roots, rows };
}

/** Forget removed or externally rewritten files without introducing a disk cache. */
export function invalidateSessionIndex(paths: readonly string[]): void {
  for (const path of paths) sessionInfoCache.delete(resolve(path));
}

export function flattenForest(forest: SessionForest, collapsed: ReadonlySet<string>): SessionRow[] {
  const result: SessionRow[] = [];
  const visit = (row: SessionRow) => {
    result.push(row);
    if (!collapsed.has(row.resolvedPath)) {
      for (const child of row.children) visit(child);
    }
  };
  for (const root of forest.roots) visit(root);
  return result;
}

export function descendantsOf(forest: SessionForest, targetPath: string): SessionRow[] {
  const target = canonicalSessionPath(targetPath);
  const selected = forest.rows.find((row) => row.resolvedPath === target);
  if (!selected) return [];
  const result: SessionRow[] = [];
  const visit = (row: SessionRow) => {
    result.push(row);
    for (const child of row.children) visit(child);
  };
  visit(selected);
  return result;
}

export function searchForest(forest: SessionForest, query: string): SessionRow[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return flattenForest(forest, new Set());
  const terms = normalized.split(/\s+/).filter(Boolean);
  const directMatches = forest.rows.filter((row) => {
    const haystack = [row.title, row.name, row.firstMessage, row.cwd, row.id, row.managedTask?.status]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  // Search is contextual rather than a flat list: a matching parent brings its
  // complete child tree, while a matching child brings the ancestor chain that
  // explains where it belongs.
  const included = new Set<string>();
  const byPath = new Map(forest.rows.map((row) => [row.resolvedPath, row]));
  const includeDescendants = (row: SessionRow) => {
    if (included.has(row.resolvedPath)) return;
    included.add(row.resolvedPath);
    for (const child of row.children) includeDescendants(child);
  };
  for (const match of directMatches) {
    includeDescendants(match);
    let ancestor = match.parentPath ? byPath.get(match.parentPath) : undefined;
    while (ancestor && !included.has(ancestor.resolvedPath)) {
      included.add(ancestor.resolvedPath);
      ancestor = ancestor.parentPath ? byPath.get(ancestor.parentPath) : undefined;
    }
  }

  const result: SessionRow[] = [];
  const visit = (row: SessionRow) => {
    if (!included.has(row.resolvedPath)) return;
    result.push(row);
    for (const child of row.children) visit(child);
  };
  for (const root of forest.roots) visit(root);
  return result;
}

function canonicalSessionPath(path: string): string {
  return canonicalExistingAncestor(resolve(path));
}

/**
 * Display-only title. A transcript's first message keeps its newlines (the
 * search haystack still needs the raw `firstMessage`), but a row title is one
 * logical line: an embedded newline pushes the `cwd · date · N msg` segment
 * off-screen and prints one row as several.
 */
function sanitizeTitle(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

async function listSessionInfosIncrementally(sessionDir?: string): Promise<SessionInfo[]> {
  const root = resolve(sessionDir ?? join(getAgentDir(), "sessions"));
  const recursive = sessionDir === undefined;
  const scanKey = `${recursive ? "recursive" : "flat"}:${root}`;
  const existing = scanInFlight.get(scanKey);
  if (existing) return existing;

  const scan = scanSessionRoot(root, recursive).finally(() => {
    scanInFlight.delete(scanKey);
  });
  scanInFlight.set(scanKey, scan);
  return scan;
}

async function scanSessionRoot(root: string, recursive: boolean): Promise<SessionInfo[]> {
  const paths = await discoverSessionFiles(root, recursive);
  const discovered = new Set(paths);
  const infos = await mapConcurrent(paths, SESSION_LOAD_CONCURRENCY, async (path) => {
    try {
      const fileStat = await stat(path);
      const cached = sessionInfoCache.get(path);
      if (
        cached
        && cached.size === fileStat.size
        && cached.mtimeMs === fileStat.mtimeMs
        && cached.ctimeMs === fileStat.ctimeMs
      ) {
        return cached.info;
      }
      const info = await readSessionInfo(path, fileStat.mtime);
      if (info) {
        sessionInfoCache.set(path, {
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          ctimeMs: fileStat.ctimeMs,
          info,
        });
      }
      else sessionInfoCache.delete(path);
      return info;
    } catch {
      sessionInfoCache.delete(path);
      return undefined;
    }
  });

  for (const path of sessionInfoCache.keys()) {
    if (isInsideRoot(root, path) && !discovered.has(path)) sessionInfoCache.delete(path);
  }
  return infos.filter((info): info is SessionInfo => Boolean(info)).sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

async function discoverSessionFiles(root: string, recursive: boolean): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const direct = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => resolve(root, entry.name));
  if (!recursive) return direct;

  const directories = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
  const nested = await mapConcurrent(directories, SESSION_LOAD_CONCURRENCY, async (entry) => {
    const directory = join(root, entry.name);
    try {
      return (await readdir(directory, { withFileTypes: true }))
        .filter((child) => child.isFile() && child.name.endsWith(".jsonl"))
        .map((child) => resolve(directory, child.name));
    } catch {
      return [];
    }
  });
  return [...direct, ...nested.flat()];
}

async function readSessionInfo(path: string, modified: Date): Promise<SessionInfo | undefined> {
  const raw = await readFile(path, "utf8");
  const lines = raw.split(/\r?\n/);
  const headerLine = lines.find((line) => line.trim());
  if (!headerLine) return undefined;

  let header: Record<string, unknown>;
  try {
    const parsed = JSON.parse(headerLine.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed) || parsed.type !== "session" || typeof parsed.id !== "string") return undefined;
    header = parsed;
  } catch {
    return undefined;
  }

  let messageCount = 0;
  let firstMessage = "";
  let name: string | undefined;
  let lastActivityTime: number | undefined;
  for (const line of lines) {
    if (/^\s*\{\s*"type"\s*:\s*"message"/.test(line)) {
      messageCount += 1;
      const conversationalRole = /"role"\s*:\s*"(user|assistant)"/.exec(line)?.[1];
      if (conversationalRole) {
        const entryTimestamp = /"timestamp"\s*:\s*"([^"]+)"/.exec(line)?.[1];
        const activityTime = entryTimestamp ? new Date(entryTimestamp).getTime() : NaN;
        if (!Number.isNaN(activityTime)) lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
      }
      if (!firstMessage && conversationalRole === "user") {
        const entry = parseRecord(line);
        const message = entry && isRecord(entry.message) ? entry.message : undefined;
        if (message?.role === "user") firstMessage = extractMessageText(message);
      }
      continue;
    }
    if (/^\s*\{\s*"type"\s*:\s*"session_info"/.test(line)) {
      const entry = parseRecord(line);
      name = typeof entry?.name === "string" ? entry.name.trim() || undefined : undefined;
    }
  }

  const created = typeof header.timestamp === "string" ? new Date(header.timestamp) : modified;
  const validCreated = Number.isNaN(created.getTime()) ? modified : created;
  return {
    path,
    id: header.id as string,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    name,
    parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
    created: validCreated,
    modified: lastActivityTime && lastActivityTime > 0 ? new Date(lastActivityTime) : validCreated,
    messageCount,
    firstMessage: firstMessage || "(no messages)",
    allMessagesText: "",
  };
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function extractMessageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text")
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join(" ");
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function isInsideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
