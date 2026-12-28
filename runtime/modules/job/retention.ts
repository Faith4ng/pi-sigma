import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { hostState, RUNTIME_DIR } from "../../sigma/host-runtime.ts";
import { hasSavedBuildOutcome, jobKind, readBuildJson, readJob, writeBuildJson, type BuildJob, type BuildResult, type BuildView, type BuildViewResult } from "./store.ts";
import { finishBuildView } from "./terminal.ts";

const RETIRE_REQUEST = "retire-view.json";
// Preserve the registry used by hosts loaded before the module move.
const JOB_VIEWS_KEY = `job-views:${join(RUNTIME_DIR, "builds")}`;

function launchedJobViews(): Set<string> {
  // Keep the same registry across reloads, but never infer ownership from an
  // incompatible value left under the key or from older jobs on disk.
  return hostState(JOB_VIEWS_KEY, () => new Set<string>(), (value) => value instanceof Set
    && typeof value.add === "function" && typeof value.clear === "function"
    && typeof value[Symbol.iterator] === "function");
}

function retentionMs(job: BuildJob): number | undefined {
  const ms = job.finishedPaneTtlMs;
  if (jobKind(job) === "job" && !job.keepTab && typeof ms === "number"
    && Number.isInteger(ms) && ms >= 0 && ms <= 86_400_000) return ms;
}

export function rememberJobView(dir: string, job: BuildJob): void {
  if (retentionMs(job) !== undefined) launchedJobViews().add(dir);
}

function waitForRetirement(dir: string, delayMs: number): Promise<void> {
  const request = join(dir, RETIRE_REQUEST);
  return new Promise((resolve) => {
    let watcher: FSWatcher | undefined;
    const retire = () => {
      clearTimeout(timer);
      watcher?.close();
      resolve();
    };
    const timer = setTimeout(retire, delayMs);
    const checkRequest = () => { if (existsSync(request)) retire(); };
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (!file || file === RETIRE_REQUEST) checkRequest();
      });
      watcher.on("error", () => watcher?.close());
    } catch { /* The TTL still applies if the early-close request cannot be watched. */ }
    checkRequest(); // A quit can be recorded before, or while, the watch is installed.
  });
}

function recordViewResult(dir: string, value: BuildViewResult): void {
  writeBuildJson(dir, "view-result.json", value);
}

function reportCleanupError(dir: string, job: BuildJob, error: unknown): void {
  const note = String(error instanceof Error ? error.message : error).slice(0, 300);
  process.stderr.write(`[sigma ${jobKind(job)}] View cleanup (${job.id}): ${note}\n`);
  try { recordViewResult(dir, { state: "unconfirmed", note }); } catch { /* The task result is independent. */ }
}

/** Called by the private tmux runner after recording the result and log durability. */
export async function finalizeBuildView(dir: string, job: BuildJob, result: BuildResult, finish = finishBuildView): Promise<void> {
  try {
    const ttl = retentionMs(job);
    if (jobKind(job) === "job" && job.finishedPaneTtlMs !== undefined && !job.keepTab && ttl === undefined) {
      throw new Error("The recorded job retention time is invalid; the tab was left alone");
    }
    if (ttl === undefined || !hasSavedBuildOutcome(result)) {
      recordViewResult(dir, { state: await finish(dir, job, result) });
      return;
    }

    const view = readBuildJson<BuildView>(dir, "view.json");
    if (!view) {
      recordViewResult(dir, { state: "detached" });
      return;
    }
    let state = await finish(dir, job, result, { deferClose: ttl > 0, expectedView: view });
    if (state === "kept" && ttl > 0) {
      recordViewResult(dir, { state: "retained", view });
      // This timer belongs to the runner, so a job that finishes after Pi exits
      // still gets the same retention window. The real command already ended.
      await waitForRetirement(dir, ttl);
      state = await finish(dir, job, result, { expectedView: view });
    }
    recordViewResult(dir, { state, view });
  } catch (error) {
    reportCleanupError(dir, job, error);
  }
}

export async function closeFinishedJobViewsForSessionShutdown(reason: string | undefined, finish = finishBuildView): Promise<void> {
  if (reason !== "quit") return;
  let views: string[];
  try {
    const launchedViews = launchedJobViews();
    views = [...launchedViews].filter((dir) => typeof dir === "string");
    launchedViews.clear();
  } catch {
    // The runner still owns TTL cleanup if early retirement cannot be tracked.
    return;
  }
  const signal = AbortSignal.timeout(5_000);
  await Promise.all(views.map(async (dir) => {
    try {
      const result = readBuildJson<BuildResult>(dir, "result.json");
      if (!result || !hasSavedBuildOutcome(result)) return;
      const receipt = readBuildJson<BuildViewResult>(dir, "view-result.json");
      if (!receipt || receipt.state === "retained") {
        // Leave tab mutations to the runner while it owns the timer.
        writeBuildJson(dir, RETIRE_REQUEST, { requestedAt: Date.now() });
      } else if (receipt.state === "kept" && receipt.view) {
        // The TTL check already ran, but focus may have changed since then.
        const job = readJob(dir);
        if (retentionMs(job) === undefined) return;
        try {
          const state = await finish(dir, job, result, { expectedView: receipt.view, signal });
          recordViewResult(dir, { state, view: receipt.view });
        } catch (error) {
          reportCleanupError(dir, job, error);
        }
      }
    } catch (error) {
      // A failed quit request must not overwrite the runner's cleanup receipt.
      process.stderr.write(`[sigma job] Could not retire tab for ${basename(dir)} on quit: ${String(error instanceof Error ? error.message : error).slice(0, 300)}\n`);
    }
  }));
}
