import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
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

  constructor(cwd: string) {
    const canonicalCwd = canonicalExistingAncestor(cwd);
    this.legacyDir = join(canonicalCwd, ".pi", "sigma");
    this.dir = sigmaStateDir(canonicalCwd);
    this.path = join(this.dir, "tasks.json");
    ensureDirectoryWithoutSymlinks(dirname(this.dir));
    migrateLegacyState(this.legacyDir, this.dir, this.path);
    ensureDirectoryWithoutSymlinks(this.dir);
    sanitizeExistingLedger(this.path);
  }

  load(): PersistedState {
    if (!isSafeRegularFile(this.path)) return cloneState(EMPTY_STATE);

    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<PersistedState>;
      if (!parsed || parsed.version !== SIGMA_VERSION || !parsed.tasks || typeof parsed.tasks !== "object") {
        return cloneState(EMPTY_STATE);
      }
      return {
        version: SIGMA_VERSION,
        tasks: Object.fromEntries(
          Object.entries(parsed.tasks)
            .filter((entry): entry is [string, TaskRecord] => {
              const value = entry[1];
              return Boolean(value && typeof value === "object" && typeof value.taskId === "string");
            })
            .map(([taskId, task]) => [taskId, normalizeLoadedTask(task)] as const),
        ),
      };
    } catch {
      return cloneState(EMPTY_STATE);
    }
  }

  save(state: PersistedState): void {
    ensureDirectoryWithoutSymlinks(this.dir);
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(stateForDisk(state), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.path);
  }

  upsert(task: TaskRecord): void {
    const state = this.load();
    state.tasks[task.taskId] = task;
    this.save(state);
  }

  remove(taskId: string): void {
    const state = this.load();
    delete state.tasks[taskId];
    this.save(state);
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = Object.values(this.load().tasks);
    return parentSessionPath
      ? tasks.filter((task) => task.parentSessionPath === parentSessionPath)
      : tasks;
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
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, filePath);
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

function sanitizeExistingLedger(pathValue: string): void {
  if (!isSafeRegularFile(pathValue)) return;
  try {
    const original = readFileSync(pathValue, "utf8");
    const parsed = JSON.parse(original) as Partial<PersistedState>;
    if (parsed.version !== SIGMA_VERSION || !parsed.tasks || typeof parsed.tasks !== "object") return;
    const sanitized = `${JSON.stringify(stateForDisk(parsed as PersistedState), null, 2)}\n`;
    if (sanitized === original) return;
    const temporary = `${pathValue}.${process.pid}.${Date.now()}.sanitize.tmp`;
    writeFileSync(temporary, sanitized, { encoding: "utf8", mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, pathValue);
  } catch {
    // A malformed or concurrently replaced ledger is handled by load(); do
    // not make startup fail solely because an old diagnostic file is stale.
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
