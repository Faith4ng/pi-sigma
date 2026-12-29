import { extractMessageText, parseTranscriptRecord } from "../../sigma/transcript.ts";
import { isRecord } from "../../sigma/values.ts";
import { createHash, type Hash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { canonicalExistingAncestor } from "../../sigma/path-policy.ts";
import type { TaskRecord } from "./types.ts";
import { attemptLabel, indexSessionAttempts, matchSessionAttempt, type SessionAttempt, type SessionAttemptIndex } from "./session-attempts.ts";

const SESSION_LOAD_CONCURRENCY = 16;
const PREVIEW_SESSION_LIMIT = 32;
const VERIFY_CHUNK_BYTES = 64 * 1024;

type FileStamp = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;

interface SessionParseState {
  id: string;
  cwd: string;
  parentSessionPath?: string;
  created?: Date;
  name?: string;
  firstMessage: string;
  messageCount: number;
  lastActivityTime?: number;
}

interface CachedSessionInfo {
  stamp: FileStamp;
  state: SessionParseState;
  appendDigest?: string;
  info: SessionInfo;
}

interface IndexedSession {
  info: SessionInfo;
  resolvedPath: string;
  parentPath?: string;
}

interface SessionSnapshot {
  revision: number;
  sessions: readonly IndexedSession[];
}

const sessionInfoCache = new Map<string, CachedSessionInfo>();
const sessionSnapshots = new Map<string, SessionSnapshot>();
const scanInFlight = new Map<string, Promise<SessionSnapshot>>();
let indexRevision = 0;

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
  attempt?: SessionAttempt;
  orphanedParent: boolean;
}

export interface SessionForest {
  roots: SessionRow[];
  rows: SessionRow[];
}

interface SessionPreview {
  directory: string;
  currentSessionPath?: string;
  publish: (forest: SessionForest) => void;
}

type PreviewRequest = SessionPreview & { tasks: readonly TaskRecord[]; history?: SessionAttemptIndex };

export async function loadSessionForest(
  tasks: readonly TaskRecord[] = [], sessionDir?: string, preview?: SessionPreview,
  history?: SessionAttemptIndex,
): Promise<SessionForest> {
  let snapshot: SessionSnapshot;
  do {
    snapshot = await listIndexedSessions(sessionDir, preview && { ...preview, tasks, history });
    // A rename or trash operation can invalidate the index while we wait.
  } while (snapshot.revision !== indexRevision);
  return buildSessionForest(snapshot.sessions, tasks, history);
}

/** A preview from the last scan; callers must refresh before acting on its rows. */
export function getCachedSessionForest(
  tasks: readonly TaskRecord[] = [], sessionDir?: string, history?: SessionAttemptIndex,
): SessionForest | undefined {
  const snapshot = sessionSnapshots.get(sessionScanScope(sessionDir).key);
  return snapshot ? buildSessionForest(snapshot.sessions, tasks, history) : undefined;
}

function buildSessionForest(
  sessions: readonly IndexedSession[], tasks: readonly TaskRecord[], history?: SessionAttemptIndex,
): SessionForest {
  // Cache only session metadata, not mutable picker rows or a parent's task state.
  const taskBySession = new Map<string, TaskRecord>();
  const managedAttempts = indexSessionAttempts(tasks);
  const sessionPathById = new Map<string, string | undefined>();
  if (tasks.length || history?.size) {
    for (const { info } of sessions) {
      // A copied transcript may have the same header. Only a recorded path
      // can identify which of those files belongs to the attempt.
      sessionPathById.set(info.id, sessionPathById.has(info.id) ? undefined : info.path);
    }
  }
  if (tasks.length > 0) {
    const canonicalPaths = new Map(sessions.map(({ info, resolvedPath }) => [info.path, resolvedPath]));
    const taskPath = (path: string): string => canonicalPaths.get(resolve(path)) ?? canonicalSessionPath(path);
    for (const task of tasks) {
      for (const attempt of task.attempts) {
        const path = attempt.sessionPath ?? sessionPathById.get(attempt.sessionId);
        if (path) taskBySession.set(taskPath(path), task);
      }
      const childPath = task.childSessionPath ?? (task.childSessionId ? sessionPathById.get(task.childSessionId) : undefined);
      if (childPath) taskBySession.set(taskPath(childPath), task);
    }
  }

  const rows: SessionRow[] = sessions.map(({ info, resolvedPath, parentPath }): SessionRow => {
    const candidate = taskBySession.get(resolvedPath);
    const attempts = candidate ? managedAttempts : history;
    const attempt = sessionPathById.get(info.id) || attempts?.get(info.id)?.path
      ? matchSessionAttempt(attempts, info, candidate) : undefined;
    // Older records with no attempts can still supply a direct child link.
    // When an attempt exists, a new file at a recycled path cannot control it.
    const managedTask = candidate?.attempts.length && !attempt ? undefined : candidate;
    return {
      path: info.path,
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
      parentPath,
      children: [],
      managedTask,
      attempt,
      orphanedParent: false,
    };
  });

  return linkSessionRows(rows);
}

/** Relink in activity order after a scan or partial group deletion. Rows belong to the picker. */
export function linkSessionRows(rows: SessionRow[]): SessionForest {
  const byPath = new Map(rows.map((row) => [row.resolvedPath, row]));
  const roots: SessionRow[] = [];
  for (const row of rows) row.children = [];
  for (const row of rows) {
    const parent = row.parentPath ? byPath.get(row.parentPath) : undefined;
    const linked = parent && parent !== row;
    row.orphanedParent = Boolean(row.parentPath && !linked);
    if (linked) parent.children.push(row);
    else roots.push(row);
  }

  // Snapshots are already sorted by activity, including each sibling subset.
  return { roots, rows };
}

/** Forget removed or rewritten files and do not seed a picker from the old view. */
export function invalidateSessionIndex(paths: readonly string[]): void {
  if (paths.length === 0) return;
  for (const path of paths) sessionInfoCache.delete(resolve(path));
  sessionSnapshots.clear();
  indexRevision += 1;
}

export function flattenForest(
  forest: SessionForest,
  collapsed: ReadonlySet<string>,
  included?: ReadonlySet<string>,
): SessionRow[] {
  const result: SessionRow[] = [];
  const visit = (row: SessionRow) => {
    if (included && !included.has(row.resolvedPath)) return;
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

/** Only follow links between indexed rows. Context ancestors must never bring in unrelated siblings. */
export function relatedSessionPaths(
  forest: SessionForest,
  matches: readonly SessionRow[],
  direction: "ancestors" | "descendants" | "both",
): Set<string> {
  const included = new Set<string>();
  const pending = [...matches];
  while (pending.length > 0) {
    const row = pending.pop()!;
    if (included.has(row.resolvedPath)) continue;
    included.add(row.resolvedPath);
    if (direction !== "ancestors") {
      for (const child of row.children) pending.push(child);
    }
  }
  if (direction === "descendants") return included;

  // Finish all descendant walks first. A row can match directly and also be
  // an ancestor of an earlier match in activity order.
  const byPath = new Map(forest.rows.map((row) => [row.resolvedPath, row]));
  for (const match of matches) {
    let ancestor = match.parentPath ? byPath.get(match.parentPath) : undefined;
    while (ancestor && !included.has(ancestor.resolvedPath)) {
      included.add(ancestor.resolvedPath);
      ancestor = ancestor.parentPath ? byPath.get(ancestor.parentPath) : undefined;
    }
  }
  return included;
}

export function searchForest(forest: SessionForest, query: string, collapsed: ReadonlySet<string> = new Set()): SessionRow[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return flattenForest(forest, collapsed);
  const terms = normalized.split(/\s+/).filter(Boolean);
  const directMatches = forest.rows.filter((row) => {
    const haystack = [row.title, row.name, row.firstMessage, row.cwd, row.id,
      row.attempt?.status ?? row.managedTask?.status, attemptLabel(row.attempt), row.attempt?.failureKind]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  return flattenForest(forest, collapsed, relatedSessionPaths(forest, directMatches, "both"));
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

function sessionScanScope(sessionDir?: string) {
  const root = resolve(sessionDir ?? join(getAgentDir(), "sessions"));
  const recursive = sessionDir === undefined;
  return { root, recursive, key: `${recursive ? "recursive" : "flat"}:${root}` };
}

function listIndexedSessions(sessionDir?: string, preview?: PreviewRequest): Promise<SessionSnapshot> {
  const { root, recursive, key } = sessionScanScope(sessionDir);
  const existing = scanInFlight.get(key);
  if (existing) return existing;

  const scan = refreshSessionSnapshot(root, recursive, key, preview).finally(() => {
    scanInFlight.delete(key);
  });
  scanInFlight.set(key, scan);
  return scan;
}

async function refreshSessionSnapshot(
  root: string, recursive: boolean, key: string, preview?: PreviewRequest,
): Promise<SessionSnapshot> {
  const revision = indexRevision;
  if (preview && !sessionSnapshots.has(key)) {
    const infos = await loadPreviewInfos(root, recursive, preview);
    if (revision === indexRevision && infos.length > 0) {
      preview.publish(buildSessionForest(indexSessions(infos), preview.tasks, preview.history));
    }
  }
  const infos = await scanSessionRoot(root, recursive);
  if (revision !== indexRevision) return { revision, sessions: [] };
  const snapshot = { revision, sessions: indexSessions(infos) };
  sessionSnapshots.set(key, snapshot);
  return snapshot;
}

function indexSessions(infos: SessionInfo[]): IndexedSession[] {
  return infos.sort((a, b) => b.modified.getTime() - a.modified.getTime()).map((info) => ({
    info,
    resolvedPath: canonicalSessionPath(info.path),
    parentPath: info.parentSessionPath ? canonicalSessionPath(info.parentSessionPath) : undefined,
  }));
}

async function loadPreviewInfos(root: string, recursive: boolean, preview: PreviewRequest): Promise<SessionInfo[]> {
  const listed = new Map<string, Promise<string[]>>();
  const list = (directory: string): Promise<string[]> => {
    // Use the same directories and regular .jsonl entries as the full scan.
    // A ledger or transcript reference does not grant a new read root.
    if (!scansDirectory(root, recursive, directory)) return Promise.resolve([]);
    let paths = listed.get(directory);
    if (!paths) {
      paths = discoverSessionFiles(directory, false);
      listed.set(directory, paths);
    }
    return paths;
  };
  const findKnown = async (path: string): Promise<string | undefined> =>
    (await list(dirname(path))).includes(path) ? path : undefined;
  const known = new Set<string>();
  if (preview.currentSessionPath) known.add(resolve(preview.currentSessionPath));
  for (const task of preview.tasks) {
    for (const path of [task.childSessionPath, task.attempts.at(-1)?.sessionPath]) {
      if (path) known.add(resolve(path));
    }
  }
  const [knownPaths, localPaths] = await Promise.all([
    mapConcurrent([...known].slice(0, PREVIEW_SESSION_LIMIT / 2), SESSION_LOAD_CONCURRENCY, findKnown),
    list(resolve(preview.directory)),
  ]);
  const paths = new Set(knownPaths.filter((path): path is string => path !== undefined));
  // Pi filenames are usually time-prefixed. This order just prioritizes the
  // preview budget; the final index always sorts by actual activity.
  for (const path of localPaths.slice().sort().reverse()) {
    if (paths.size >= PREVIEW_SESSION_LIMIT) break;
    paths.add(path);
  }
  const infos = await readSessionInfos([...paths]);
  const parents = new Set(infos.flatMap((info) => info.parentSessionPath ? [resolve(info.parentSessionPath)] : []));
  const missingParents = [...parents].filter((path) => !paths.has(path));
  const ancestorPaths = await mapConcurrent(missingParents, SESSION_LOAD_CONCURRENCY, findKnown);
  infos.push(...await readSessionInfos(ancestorPaths.filter((path): path is string => path !== undefined)));
  return infos;
}

async function readSessionInfos(paths: readonly string[]): Promise<SessionInfo[]> {
  return (await mapConcurrent(paths, SESSION_LOAD_CONCURRENCY, loadSessionInfo))
    .filter((info): info is SessionInfo => info !== undefined);
}

async function scanSessionRoot(root: string, recursive: boolean): Promise<SessionInfo[]> {
  const paths = await discoverSessionFiles(root, recursive);
  const infos = await readSessionInfos(paths);
  const discovered = new Set(paths);
  for (const path of sessionInfoCache.keys()) {
    if (scansDirectory(root, recursive, dirname(path)) && !discovered.has(path)) sessionInfoCache.delete(path);
  }
  return infos;
}

function scansDirectory(root: string, recursive: boolean, directory: string): boolean {
  return directory === root || (recursive && dirname(directory) === root);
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

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Revalidate one selected row without reindexing the directory. */
export async function sessionFileMatches(row: Pick<SessionRow, "path" | "resolvedPath" | "id">): Promise<boolean> {
  try {
    if (canonicalSessionPath(row.path) !== row.resolvedPath) return false;
    const stamp = await stat(row.path);
    if (!stamp.isFile()) return false;
    const cached = sessionInfoCache.get(row.path);
    if (cached && sameStamp(cached.stamp, stamp)) return cached.info.id === row.id;
    const file = await open(row.path, "r");
    try {
      const current = await file.stat();
      if (!current.isFile()) return false;
      const bytes = await readRange(file, 0, Math.min(current.size, VERIFY_CHUNK_BYTES));
      if (!bytes) return false;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      if (bytes.length < current.size) lines.pop(); // Discard the possibly partial final line.
      return parseSessionHeader(lines)?.id === row.id;
    } finally { await file.close(); }
  } catch { return false; }
}

async function loadSessionInfo(path: string): Promise<SessionInfo | undefined> {
  try {
    const cached = sessionInfoCache.get(path);
    const discovered = await stat(path);
    if (cached && sameStamp(cached.stamp, discovered)) return cached.info;
    sessionInfoCache.delete(path);
    const file = await open(path, "r");
    try {
      let stamp = await file.stat();
      if (!stamp.isFile()) return undefined;
      let parsed = await readAppend(file, stamp, cached);
      let stable = false;
      if (parsed) {
        const afterAppend = await file.stat();
        stable = sameStamp(stamp, afterAppend);
        if (!stable) {
          stamp = afterAppend;
          parsed = undefined;
        }
      }
      if (!parsed) {
        parsed = await readFull(file, stamp.size);
        stable = sameStamp(stamp, await file.stat());
      }
      if (!parsed) return undefined;
      const { state, appendDigest } = parsed;
      const created = state.created ?? stamp.mtime;
      const info: SessionInfo = {
        path, id: state.id, cwd: state.cwd, name: state.name, parentSessionPath: state.parentSessionPath,
        created,
        modified: state.lastActivityTime && state.lastActivityTime > 0 ? new Date(state.lastActivityTime) : created,
        messageCount: state.messageCount,
        firstMessage: state.firstMessage || "(no messages)",
        allMessagesText: "",
      };
      // A writer racing this read must not seed the next append check.
      if (stable) sessionInfoCache.set(path, { stamp, state, appendDigest, info });
      return info;
    } finally { await file.close(); }
  } catch {
    sessionInfoCache.delete(path);
    return undefined;
  }
}

interface ParsedSession {
  state: SessionParseState;
  appendDigest?: string;
}

async function readAppend(file: FileHandle, stamp: FileStamp, cached?: CachedSessionInfo): Promise<ParsedSession | undefined> {
  if (!cached?.appendDigest || stamp.dev !== cached.stamp.dev || stamp.ino !== cached.stamp.ino
    || stamp.size <= cached.stamp.size) return undefined;

  // Growing files can be rewritten in place. Verify the entire old prefix in
  // bounded chunks before reusing parse state; only decode/parse the suffix.
  const hash = createHash("sha256");
  if (!await hashPrefix(file, cached.stamp.size, hash) || hash.copy().digest("hex") !== cached.appendDigest) return undefined;
  const tail = await readRange(file, cached.stamp.size, stamp.size - cached.stamp.size);
  if (!tail) return undefined;
  const state = { ...cached.state };
  applySessionLines(state, tail.toString("utf8").split(/\r?\n/));
  return { state, appendDigest: tail.at(-1) === 10 ? hash.update(tail).digest("hex") : undefined };
}

async function hashPrefix(file: FileHandle, size: number, hash: Hash): Promise<boolean> {
  const chunk = Buffer.allocUnsafe(Math.min(size, VERIFY_CHUNK_BYTES));
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (bytesRead === 0) return false;
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return true;
}

async function readRange(file: FileHandle, start: number, size: number): Promise<Buffer | undefined> {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, start + offset);
    if (bytesRead === 0) return undefined;
    offset += bytesRead;
  }
  return bytes;
}

async function readFull(file: FileHandle, size: number): Promise<ParsedSession | undefined> {
  const bytes = await readRange(file, 0, size);
  if (!bytes) return undefined;
  const lines = bytes.toString("utf8").split(/\r?\n/);
  const header = parseSessionHeader(lines);
  if (!header) return undefined;
  const state: SessionParseState = { ...header, firstMessage: "", messageCount: 0 };
  applySessionLines(state, lines);
  const appendDigest = bytes.at(-1) === 10 ? createHash("sha256").update(bytes).digest("hex") : undefined;
  return { state, appendDigest };
}

function parseSessionHeader(lines: string[]) {
  const headerLine = lines.find((line) => line.trim());
  const header = headerLine && parseTranscriptRecord(headerLine.replace(/^\uFEFF/, ""));
  if (!header || header.type !== "session" || typeof header.id !== "string") return undefined;
  const created = typeof header.timestamp === "string" ? new Date(header.timestamp) : undefined;
  return {
    id: header.id,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
    created: created && !Number.isNaN(created.getTime()) ? created : undefined,
  };
}

function applySessionLines(state: SessionParseState, lines: string[]): void {
  for (const line of lines) {
    if (/^\s*\{\s*"type"\s*:\s*"message"/.test(line)) {
      state.messageCount += 1;
      const conversationalRole = /"role"\s*:\s*"(user|assistant)"/.exec(line)?.[1];
      if (conversationalRole) {
        const entryTimestamp = /"timestamp"\s*:\s*"([^"]+)"/.exec(line)?.[1];
        const activityTime = entryTimestamp ? new Date(entryTimestamp).getTime() : NaN;
        if (!Number.isNaN(activityTime)) state.lastActivityTime = Math.max(state.lastActivityTime ?? 0, activityTime);
      }
      if (!state.firstMessage && conversationalRole === "user") {
        const entry = parseTranscriptRecord(line);
        const message = entry && isRecord(entry.message) ? entry.message : undefined;
        if (message?.role === "user") state.firstMessage = extractMessageText(message);
      }
      continue;
    }
    if (/^\s*\{\s*"type"\s*:\s*"session_info"/.test(line)) {
      const entry = parseTranscriptRecord(line);
      state.name = typeof entry?.name === "string" ? entry.name.trim() || undefined : undefined;
    }
  }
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
