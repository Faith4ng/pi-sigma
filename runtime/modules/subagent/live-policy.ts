/**
 * `/live` selection policy — deliberately free of `pi-tui` imports so the rule
 * can be unit-tested without the TUI package (live-viewer.ts is not).
 *
 * The one runtime import, `isBlocked`, is the manager's own authoritative
 * waiting predicate (`blockedSince` on a child-active attempt). Borrowing it
 * instead of re-deriving the rule here is what keeps "waiting for a human" from
 * silently drifting apart from the marker the Job Board and the notifier use;
 * it pulls in no `pi-tui` code, so this module stays unit-testable on its own.
 */
import { resolve } from "node:path";
import { isBlocked } from "./task-manager.ts";
import type { TaskRecord, TaskStatus } from "./types.ts";

// `blocked` stays deliberately absent: it is a herdr *agent* state, and H5's
// waiting signal is intentionally NOT an agent state either — the bridge writes
// a `state_labels` entry orthogonal to the state machine (measured: releasing a
// herdr `blocked` state lands on `done` 3 times out of 4, and `pane-runner.ts`
// treats `idle|done` as terminal). A child waiting on a human is still running;
// `task.blockedSince` is the marker, `LIVE_STATUSES` already covers it.
const LIVE_STATUSES: readonly TaskStatus[] = ["queued", "starting", "running", "retrying"];
const TERMINAL_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled", "orphaned"];

export function isActiveTask(status: TaskStatus): boolean {
  return LIVE_STATUSES.includes(status);
}

export function isTerminalTask(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * Ids a task answers to.
 *
 * A child tab is labelled with the first characters of its **session** id
 * (`σ explorer·1a38`), while every id the user is ever told to type is a
 * **task** id (`1f4d2ae8…`). The mismatch is what made `/live <what-you-see>`
 * fail: the user reads `1a38` off the tab and gets "task not found".
 *
 * Resolving on both spellings here (instead of relabelling the tab) keeps the
 * label contract that `scripts/probe-pane-runner.ts` and the lamp sampler
 * already reclaim tabs by.
 */
export function taskAliasIds(task: TaskRecord): string[] {
  const ids: string[] = [task.taskId];
  for (const attempt of task.attempts ?? []) {
    if (attempt.sessionId) ids.push(attempt.sessionId);
  }
  if (task.childSessionPath) {
    // `<timestamp>_<uuid>.jsonl` — the uuid is what the tab label shows.
    const file = task.childSessionPath.split("/").pop() ?? "";
    const stem = file.replace(/\.jsonl$/, "");
    const uuid = stem.includes("_") ? stem.slice(stem.lastIndexOf("_") + 1) : stem;
    if (uuid) ids.push(uuid);
  }
  return ids.filter((id) => typeof id === "string" && id.length > 0);
}

export function findTaskById(
  tasks: readonly TaskRecord[],
  idOrPrefix: string,
): TaskRecord | undefined {
  const value = idOrPrefix.trim();
  if (!value) return undefined;
  const exact = tasks.find((task) => task.taskId === value);
  if (exact) return exact;
  const taskIdMatches = tasks.filter((task) => task.taskId.startsWith(value));
  if (taskIdMatches.length === 1) return taskIdMatches[0];
  if (taskIdMatches.length > 1) return undefined;
  // Fall back to the visible alias, but never guess: a prefix that names two
  // children is refused, exactly as an ambiguous task prefix is upstream.
  const byAlias = tasks.filter((task) =>
    taskAliasIds(task).some((id) => id.startsWith(value) || id === value),
  );
  return byAlias.length === 1 ? byAlias[0] : undefined;
}

/**
 * Where should `/live` send the user?
 *
 * Jumping straight into a child's own tab is only correct when there is exactly
 * one obvious child. With several alive children the user picks — guessing "the
 * newest" would silently drop the picker that used to be the whole entry point.
 * A lone alive child wins over finished ones, because finished is what you are
 * *not* watching.
 */
export function resolveLiveJump(
  tasks: readonly TaskRecord[],
  taskId?: string,
): { target?: TaskRecord; alive: TaskRecord[]; chooser: boolean } {
  const alive = tasks.filter((task) => isActiveTask(task.status));
  const explicit = taskId ? findTaskById(tasks, taskId) : undefined;
  if (explicit) return { target: explicit, alive, chooser: false };
  const only = alive.length === 1
    ? alive[0]
    : tasks.length === 1
      ? tasks[0]
      : undefined;
  return { target: only, alive, chooser: only === undefined };
}

/**
 * Present the children that are waiting on a human first.
 *
 * 3.3 — a `⏸` child has no entry point in `/live` beyond its tab lamp, so the
 * chooser lists it before the rest. This is a **stable partition, not a
 * re-sort**: tasks keep the caller's order inside their group, so the chooser's
 * existing rank/recency order — and therefore its default selection — is
 * untouched whenever nothing is waiting, and `orderWaitingTasksFirst` is the
 * identity in that case.
 *
 * The waiting test is the authoritative `isBlocked` marker (`blockedSince` on a
 * child-active attempt), never a rendering heuristic: `stalled` is silence, not
 * a question, a message that merely reads like one proves nothing, and a
 * terminal record that still carries a stale `blockedSince` is not a live child.
 * Selection, the tab jump and the view-only fallback are all left alone — this
 * only orders the list, it never redirects the user or drops a task.
 */
export function orderWaitingTasksFirst(tasks: readonly TaskRecord[]): TaskRecord[] {
  const waiting: TaskRecord[] = [];
  const rest: TaskRecord[] = [];
  for (const task of tasks) (isBlocked(task) ? waiting : rest).push(task);
  return waiting.length === 0 ? [...tasks] : [...waiting, ...rest];
}

/**
 * Is a transcript row part of the parent's "current" session scope?
 *
 * Two ways in, and the second one is the whole point:
 *
 *  1. it belongs to this working directory (the ordinary `/resume` semantic);
 *  2. it is a sigma-managed child of this session.
 *
 * A child's transcript header now carries the *child's* workspace root as its
 * cwd, because pi turns that field into the child's `ctx.cwd` and every built-in
 * file tool resolves relative paths against it (see `task-manager.ts` and
 * `writeChildSessionHeader`). For a fixer working outside the parent directory
 * that deliberately differs from the parent cwd, so a cwd-only filter would
 * hide children this very session manages and `/resume` would stop showing work
 * the Job Board still tracks. `managedTask` is the authoritative marker: it is
 * derived from the parent's own task ledger, never from transcript contents.
 */
export function isRowVisibleInCurrentScope(
  row: { cwd?: string; managedTask?: unknown },
  scopeCwd: string,
): boolean {
  if (row.managedTask !== undefined) return true;
  // An empty/blank header cwd is not a directory. `resolve("")` collapses to
  // `process.cwd()`, which would leak such rows into whatever scope happens to
  // be the process directory.
  const rowCwd = row.cwd?.trim();
  if (!rowCwd) return false;
  return resolve(rowCwd) === resolve(scopeCwd);
}
