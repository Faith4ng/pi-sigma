import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export interface BuildOwner {
  sessionId: string;
  sessionFile: string;
}

/** `build` covers authorized compiles; `job` covers any other authorized long local task. */
export type JobKind = "build" | "job";

export interface BuildJob {
  version: 1;
  id: string;
  owner: BuildOwner;
  cwd: string;
  argv: string[];
  path?: string;
  title: string;
  keepTab?: boolean;
  /** Present on jobs that use the shared finished-tab policy. */
  finishedPaneTtlMs?: number;
  createdAt: number;
  deadlineAt: number;
  tmux: string;
  herdr: { binary: string; socket: string; identity: string };
  /** Absent in manifests written before job support; those are builds. */
  kind?: JobKind;
  /** Grace between SIGTERM and SIGKILL for the managed process group. */
  stopGraceMs?: number;
}

export interface BuildView {
  tabId: string;
  paneId: string;
  workspaceId: string;
  label: string;
  openingUntil?: number;
}

interface BuildStart {
  pid: number;
  startTime: string;
  startedAt: number;
}

export type BuildOutcome = "succeeded" | "failed" | "timed_out" | "cancelled" | "not_started" | "unknown";

export interface BuildResult {
  outcome: BuildOutcome;
  startedAt?: number;
  finishedAt: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  logSaved: boolean;
  note?: string;
}

export interface BuildViewResult {
  state: "retained" | "closed" | "kept" | "detached" | "unconfirmed";
  view?: BuildView;
  note?: string;
}

const BUILD_OUTCOMES: readonly BuildOutcome[] = ["succeeded", "failed", "timed_out", "cancelled", "not_started", "unknown"];

function isBuildResult(value: unknown): value is BuildResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.outcome === "string" && (BUILD_OUTCOMES as readonly string[]).includes(entry.outcome)
    && typeof entry.finishedAt === "number" && Number.isFinite(entry.finishedAt)
    && (entry.startedAt === undefined || (typeof entry.startedAt === "number" && Number.isFinite(entry.startedAt)))
    && (entry.exitCode === null || (typeof entry.exitCode === "number" && Number.isInteger(entry.exitCode)))
    && (entry.signal === null || typeof entry.signal === "string")
    && typeof entry.logSaved === "boolean"
    && (entry.note === undefined || typeof entry.note === "string");
}

export function hasSavedBuildOutcome(result: BuildResult | undefined): boolean {
  return isBuildResult(result)
    && result.logSaved === true
    && (result.outcome === "succeeded" || result.outcome === "failed"
      || result.outcome === "timed_out" || result.outcome === "cancelled");
}

export interface BuildStatus {
  id: string;
  title: string;
  cwd: string;
  deadlineAt: number;
  state: BuildOutcome | "submitted" | "running" | "cancelling";
  logPath: string;
  result?: BuildResult;
  note?: string;
  viewNote?: string;
}

const JOB_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

export function jobKind(job: BuildJob): JobKind {
  return job.kind === "job" ? "job" : "build";
}

export function taskRoot(kind: JobKind): string {
  const state = process.env.XDG_STATE_HOME;
  return join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "pi-sigma", kind === "job" ? "jobs" : "builds");
}

export function buildRoot(): string {
  return taskRoot("build");
}

/** The private tmux session name, also used for the pane remain-on-exit target. */
export function sessionName(job: BuildJob): string {
  return jobKind(job);
}

function assertPrivateDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`Pi Sigma build state must be a private directory owned by this user: ${dir}`);
  }
}

export function createBuildDir(root: string, id: string): string {
  const dir = jobDir(root, id);
  // Linux AF_UNIX paths are limited independently of normal file paths.
  if (Buffer.byteLength(tmuxSocket(dir)) >= 104) {
    throw new Error("Pi Sigma build state path is too long for a tmux socket; use a shorter XDG_STATE_HOME");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivateDir(root);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

export function jobDir(root: string, id: string): string {
  if (!JOB_ID.test(id)) throw new Error("A full Pi Sigma build ID is required");
  return join(root, id);
}

export function tmuxSocket(dir: string): string {
  return join(dir, "tmux.sock");
}

export function logPath(dir: string): string {
  return join(dir, "build.log");
}

export function readBuildJson<T>(dir: string, name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function writeBuildJson(dir: string, name: string, value: unknown): void {
  const temporary = join(dir, `.${name}.${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600, flush: true });
  renameSync(temporary, join(dir, name));
}

export function readJob(dir: string): BuildJob {
  assertPrivateDir(dir);
  const job = readBuildJson<BuildJob>(dir, "job.json");
  if (job?.version !== 1 || job.id !== basename(dir) || !JOB_ID.test(job.id)) {
    throw new Error("Missing or invalid Pi Sigma build manifest");
  }
  return job;
}

export function ownedJob(root: string, id: string, owner: BuildOwner): { dir: string; job: BuildJob } {
  const dir = jobDir(root, id);
  const job = readJob(dir);
  if (job.owner.sessionId !== owner.sessionId || job.owner.sessionFile !== owner.sessionFile) {
    throw new Error("This build does not belong to the current Pi session");
  }
  return { dir, job };
}

export function procStartTime(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    if (fields[0] !== "Z" && fields[0] !== "X") return fields[19];
  } catch {
    return undefined;
  }
}

/** An exclusive start record makes an uncertain delivery non-replayable. */
export function claimBuildStart(dir: string): BuildStart {
  const startTime = procStartTime(process.pid);
  if (!startTime) throw new Error("Could not establish build runner identity");
  const start: BuildStart = { pid: process.pid, startTime, startedAt: Date.now() };
  writeFileSync(join(dir, "started.json"), `${JSON.stringify(start)}\n`, { flag: "wx", mode: 0o600, flush: true });
  return start;
}

export function cancellationRequested(dir: string): boolean {
  return existsSync(join(dir, "cancel.json"));
}

export function readBuildStatus(dir: string, job: BuildJob): BuildStatus {
  const base = { id: job.id, title: job.title, cwd: job.cwd, deadlineAt: job.deadlineAt, logPath: logPath(dir) };
  try {
    const result = readBuildJson<unknown>(dir, "result.json");
    if (result !== undefined) {
      if (!isBuildResult(result)) throw new Error("Invalid build result record");
      let viewNote: string | undefined;
      if (jobKind(job) === "job") {
        try {
          const view = readBuildJson<BuildViewResult>(dir, "view-result.json");
          if (view?.state === "unconfirmed") viewNote = view.note;
        } catch { /* View bookkeeping cannot invalidate a recorded task result. */ }
      }
      return { ...base, state: result.outcome, result, ...(viewNote ? { viewNote } : {}) };
    }
    const launch = readBuildJson<{ note: string }>(dir, "dispatch.json");
    const start = readBuildJson<BuildStart>(dir, "started.json");
    if (start) {
      return start.startTime && procStartTime(start.pid) === start.startTime
        ? { ...base, state: cancellationRequested(dir) ? "cancelling" : "running" }
        : { ...base, state: "unknown", note: "Runner disappeared without recording a result; do not repeat the command blindly." };
    }
    if (Date.now() >= job.deadlineAt) {
      return { ...base, state: "unknown", note: launch?.note ?? "No start or result was recorded before the deadline." };
    }
    return { ...base, state: cancellationRequested(dir) ? "cancelling" : "submitted", note: launch?.note };
  } catch {
    return { ...base, state: "unknown", note: "Could not read the build's structured state." };
  }
}

export function listBuilds(root: string, owner: BuildOwner): BuildStatus[] {
  if (!existsSync(root)) return [];
  assertPrivateDir(root);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && JOB_ID.test(entry.name))
    .flatMap((entry) => {
      try {
        const { dir, job } = ownedJob(root, entry.name, owner);
        return [{ status: readBuildStatus(dir, job), created: job.createdAt }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.created - a.created)
    .map(({ status }) => status);
}
