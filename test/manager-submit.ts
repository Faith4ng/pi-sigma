/**
 * Test-side replacement for the retired `TaskManager.submit()`.
 *
 * `submit()` was a blocking convenience wrapper around `spawn()` +
 * `awaitTerminal()` that production never called (the model-facing surface is
 * push-only), so it was removed from the `TaskManager` API. Tests still want the
 * "dispatch and wait for the terminal report" shape, so it lives here as a test
 * helper instead of production keeping a wrapper alive for tests.
 *
 * It preserves the two semantics the old tests depended on:
 * - **abort**: an aborted signal cancels the spawned task exactly as `submit`
 *   did, then returns the settled result;
 * - **duplicate**: a suppressed duplicate returns the existing task's report
 *   annotated with the `[duplicate-spawn suppressed]` banner plus the
 *   `duplicateSuppressed` flag.
 *
 * This file is not a `*.test.ts` file, so `bash scripts/test.sh` never
 * loads it as a suite.
 */
import type { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import type { TaskRecord, TaskRequest, TaskResult } from "../runtime/modules/subagent/types.ts";

/** Keep test options aligned with the real dispatch entry point. */
export type SubmitAndWaitOptions = NonNullable<Parameters<TaskManager["spawn"]>[1]>;

/** The duplicate banner the old `duplicateResult()` produced. */
function duplicateSuppressedReport(task: TaskRecord, report: string): string {
  return [
    report.trimEnd(),
    "",
    "---",
    "",
    "[duplicate-spawn suppressed]",
    `Pi Sigma did not create a new task because unreconciled task \`${task.taskId}\` has the same normalized objective and authorization envelope.`,
    "Read and reconcile this report, adjust the task materially, or set allowDuplicate only when an intentional clean rerun is required.",
    "",
  ].join("\n");
}

/**
 * `spawn()` then block on `awaitTerminal()`, preserving the old `submit()`
 * abort/cancel and duplicate-suppression behaviour for tests.
 */
export async function submitAndWait(
  manager: TaskManager,
  request: TaskRequest,
  signal: AbortSignal,
  options: SubmitAndWaitOptions = {},
): Promise<TaskResult> {
  const spawned = manager.spawn(request, options);
  // Register before cancellation, including an already-aborted parent signal:
  // cancel marks the record terminal before the active runner has shut down.
  // An independent wait signal keeps us attached until runner settlement,
  // rather than returning the provisional cancellation report on parent abort.
  const terminal = manager.awaitTerminal(spawned.task.taskId, new AbortController().signal);
  if (spawned.duplicateSuppressed) {
    const completed = await terminal;
    if (!completed) throw new Error("test helper lost the duplicate's terminal result");
    return {
      ...completed,
      report: duplicateSuppressedReport(completed.task, completed.report),
      duplicateSuppressed: true,
    };
  }

  const abortHandler = () => {
    void manager.cancel(spawned.task.taskId, "cancelled by parent tool");
  };
  if (signal.aborted) abortHandler();
  else signal.addEventListener("abort", abortHandler, { once: true });

  try {
    const completed = await terminal;
    if (!completed) throw new Error("test helper lost the task's terminal result");
    return completed;
  } finally {
    signal.removeEventListener("abort", abortHandler);
  }
}
