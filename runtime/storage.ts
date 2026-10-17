import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalExistingAncestor, ensureDirectoryWithoutSymlinks, safeTempRoot } from "./path-policy.ts";
import { CHILD_FAILURE_KINDS, type AttemptRecord, type ChildFailureKind, type PersistedState, type TaskRecord } from "./types.ts";
import { SIGMA_VERSION } from "./types.ts";

const EMPTY_STATE: PersistedState = { version: SIGMA_VERSION, tasks: {} };

export function sigmaStateDir(cwd: string): string {
  const canonicalCwd = canonicalExistingAncestor(cwd);
  const cwdHash = createHash("sha256").update(canonicalCwd, "utf8").digest("hex");
  return join(safeTempRoot(), "pi-sigma", "state", cwdHash);
}

/**
 * Private task metadata store. Full reports are deliberately kept as separate
 * artifacts; the JSON ledger only contains the metadata needed to recover the
 * task list and to correlate native child sessions.
 */
export class StateStore {
  readonly dir: string;
  readonly path: string;
  readonly legacyDir: string;
  private legacyCache?: { signature: string; state: PersistedState };

  constructor(cwd: string) {
    const canonicalCwd = canonicalExistingAncestor(cwd);
    this.legacyDir = join(canonicalCwd, ".pi", "sigma");
    this.dir = sigmaStateDir(canonicalCwd);
    this.path = join(this.dir, "tasks.json");
    ensureDirectoryWithoutSymlinks(dirname(this.dir));
    migrateLegacyState(this.legacyDir, this.dir, this.path);
    if (!pathExists(this.path) && pathExists(join(this.legacyDir, "tasks.json"))) {
      throw corruptState(join(this.legacyDir, "tasks.json"), new Error("legacy migration did not complete"));
    }
    ensureDirectoryWithoutSymlinks(this.dir);
    // The old aggregate is read-only. Rewriting it at startup races other hosts.
  }

  load(): PersistedState {
    const state = this.loadLegacy();
    let names: string[];
    try { names = readdirSync(this.recordsDir); }
    catch (error: any) { if (error?.code === "ENOENT") return state; throw error; }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.recordsDir, name);
      const record = this.readRecord(path);
      if (record.deleted) delete state.tasks[record.taskId];
      else state.tasks[record.taskId] = normalizeLoadedTask(record.task);
    }
    return state;
  }

  /** Merge explicit records; omission must never delete another host's tasks. */
  save(state: PersistedState): void {
    if (state.version !== SIGMA_VERSION) throw new Error("Unsupported Pi Sigma state version");
    for (const task of Object.values(state.tasks)) this.upsert(task);
  }

  upsert(task: TaskRecord): void {
    this.validatedLegacy(); // A damaged legacy ledger is never silently replaced.
    validateTask(task, task.taskId);
    this.writeRecord(task.taskId, { version: 1, taskId: task.taskId, task: taskForDisk(task) });
  }

  remove(taskId: string): void {
    this.validatedLegacy();
    // A tombstone also hides an old aggregate's copy without rewriting it.
    this.writeRecord(taskId, { version: 1, taskId, deleted: true });
  }

  get recordsDir(): string { return join(this.dir, "tasks.d"); }

  taskPath(taskId: string): string {
    return join(this.recordsDir, `${createHash("sha256").update(taskId).digest("hex")}.json`);
  }

  private writeRecord(taskId: string, record: unknown): void {
    const path = this.taskPath(taskId);
    if (pathExists(path)) this.readRecord(path); // Preserve corrupt evidence.
    ensureDirectoryWithoutSymlinks(this.recordsDir);
    writeTextAtomically(path, `${JSON.stringify(record)}\n`);
  }

  private readRecord(path: string): { taskId: string; deleted?: boolean; task?: TaskRecord } {
    try {
      if (!isSafeRegularFile(path)) throw new Error("not a regular file");
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (record?.version !== 1 || typeof record.taskId !== "string" || this.taskPath(record.taskId) !== path) throw new Error("invalid record envelope");
      if (record.deleted !== true) validateTask(record.task, record.taskId);
      return record;
    } catch (error) { throw corruptState(path, error); }
  }

  private loadLegacy(): PersistedState {
    return cloneState(this.validatedLegacy());
  }

  private validatedLegacy(): PersistedState {
    try {
      let info;
      try { info = lstatSync(this.path, { bigint: true }); }
      catch (error: any) { if (error?.code === "ENOENT") { this.legacyCache = undefined; return EMPTY_STATE; } throw error; }
      if (!info.isFile()) throw new Error("not a regular file");
      const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      if (this.legacyCache?.signature === signature) return this.legacyCache.state;
      const parsed = JSON.parse(readFileSync(this.path, "utf8"));
      if (parsed?.version !== SIGMA_VERSION || !parsed.tasks || typeof parsed.tasks !== "object" || Array.isArray(parsed.tasks)) throw new Error("invalid ledger/version");
      for (const [id, task] of Object.entries(parsed.tasks)) {
        validateTask(task, id);
        parsed.tasks[id] = normalizeLoadedTask(task as TaskRecord);
      }
      // Validate again only when the immutable compatibility base changes.
      // Frequent task updates must not reparse the whole historical ledger.
      this.legacyCache = { signature, state: parsed };
      return parsed;
    } catch (error) { throw corruptState(this.path, error); }
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = Object.values(this.load().tasks);
    return parentSessionPath
      ? tasks.filter((task) => task.parentSessionPath === parentSessionPath)
      : tasks;
  }
}

function corruptState(path: string, error: unknown): Error {
  return new Error(`Pi Sigma state is unreadable; original data preserved, writes refused: ${path}: ${String(error)}`);
}

function validateTask(value: any, id: string): void {
  if (!value || value.taskId !== id || !Array.isArray(value.attempts)
    || value.attempts.some((attempt: any) => !attempt || typeof attempt.attemptId !== "string" || typeof attempt.sessionId !== "string")) {
    throw new Error(`invalid Pi Sigma task ${id}`);
  }
}

function cloneState(state: PersistedState): PersistedState {
  return JSON.parse(JSON.stringify(state)) as PersistedState;
}

/**
 * Tolerant parse of legacy ledger records (decided when the rpc backend was
 * removed): the failure taxonomy shrank, and an old ledger must load instead
 * of surfacing a failure kind nothing can produce any more. The rpc runner's
 * `idle_timeout` was the same 124-exit timeout semantics as `wall_timeout`, so
 * it maps there; anything else unrecognized is simply dropped — the attempt
 * keeps its error text and retryable flag, which is what the report surfaces.
 */
const LEGACY_FAILURE_KIND_MAP: Record<string, ChildFailureKind | undefined> = {
  idle_timeout: "wall_timeout",
};

function normalizeFailureKind(value: unknown): ChildFailureKind | undefined {
  if (typeof value !== "string") return undefined;
  if ((CHILD_FAILURE_KINDS as readonly string[]).includes(value)) return value as ChildFailureKind;
  return LEGACY_FAILURE_KIND_MAP[value];
}

function normalizeLoadedTask(task: TaskRecord): TaskRecord {
  if (!Array.isArray(task.attempts)) return task;
  let changed = false;
  const attempts = task.attempts.map((attempt) => {
    const normalized = normalizeFailureKind(attempt.failureKind);
    if (normalized === attempt.failureKind) return attempt;
    changed = true;
    const copy = { ...attempt } as AttemptRecord;
    if (normalized) copy.failureKind = normalized;
    else delete copy.failureKind;
    return copy;
  });
  return changed ? { ...task, attempts } : task;
}

export function writeTextAtomically(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, content, "utf8"); } finally { closeSync(fd); }
    renameSync(temporary, filePath);
  } finally {
    try { unlinkSync(temporary); } catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  }
}

export function readTextIfExists(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function migrateLegacyState(legacyDir: string, targetDir: string, targetPath: string): void {
  const legacyPath = join(legacyDir, "tasks.json");
  if (pathExists(targetPath) || !isSafeRegularFile(legacyPath) || !isSafeDirectory(legacyDir)) return;

  const staging = `${targetDir}.migration-${process.pid}-${Date.now()}`;
  const copiedReports: string[] = [];
  const legacyReports = join(legacyDir, "reports");
  try {
    mkdirSync(join(staging, "reports"), { recursive: true, mode: 0o700 });
    if (!copyStateLedger(legacyPath, join(staging, "tasks.json"), join(targetDir, "reports"))) {
      rmSync(staging, { recursive: true, force: true });
      return;
    }

    if (isSafeDirectory(legacyReports)) {
      for (const name of readdirSync(legacyReports)) {
        if (!name.endsWith(".md")) continue;
        const source = join(legacyReports, name);
        if (!isSafeRegularFile(source)) continue;
        copyStateFile(source, join(staging, "reports", name));
        copiedReports.push(name);
      }
    }

    mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
    if (pathExists(targetDir)) {
      rmSync(staging, { recursive: true, force: true });
      return;
    }
    renameSync(staging, targetDir);

    unlinkSync(legacyPath);
    for (const name of copiedReports) {
      try {
        unlinkSync(join(legacyReports, name));
      } catch {
        // The migrated copy is authoritative; the access guard also blocks
        // any legacy file that remains after a partial cleanup.
      }
    }
    try { rmdirSync(legacyReports); } catch { /* keep non-empty legacy dirs */ }
    try { rmdirSync(legacyDir); } catch { /* keep unrelated legacy files */ }
  } catch {
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function copyStateFile(source: string, destination: string): void {
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
}

function copyStateLedger(source: string, destination: string, targetReports: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(source, "utf8")) as Partial<PersistedState>;
    if (parsed.version !== SIGMA_VERSION || !parsed.tasks || typeof parsed.tasks !== "object") return false;
    const state = stateForDisk(parsed as PersistedState);
    for (const task of Object.values(state.tasks)) {
      if (task.reportPath) task.reportPath = join(targetReports, basename(task.reportPath));
    }
    writeFileSync(destination, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(destination, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** Keep full reports in the private report artifacts, not in the task ledger. */
function stateForDisk(state: PersistedState): PersistedState {
  return {
    version: state.version,
    tasks: Object.fromEntries(
      Object.entries(state.tasks).map(([taskId, task]) => [taskId, taskForDisk(task)] as const),
    ),
  };
}

function taskForDisk(task: TaskRecord): TaskRecord {
  const copy = JSON.parse(JSON.stringify(task)) as TaskRecord;
  delete copy.finalReport;
  delete copy.partialReport;
  copy.attempts = (Array.isArray(copy.attempts) ? copy.attempts : []).map((attempt) => {
    const attemptCopy = { ...attempt } as AttemptRecord;
    delete attemptCopy.report;
    return attemptCopy;
  });
  return copy;
}

function pathExists(pathValue: string): boolean {
  try {
    lstatSync(pathValue);
    return true;
  } catch {
    return false;
  }
}

function isSafeRegularFile(pathValue: string): boolean {
  try {
    return lstatSync(pathValue).isFile();
  } catch {
    return false;
  }
}

function isSafeDirectory(pathValue: string): boolean {
  try {
    return lstatSync(pathValue).isDirectory();
  } catch {
    return false;
  }
}
