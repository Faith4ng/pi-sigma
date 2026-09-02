/**
 * `/live` selection policy — deliberately free of `pi-tui` imports so the rule
 * can be unit-tested without the TUI package (live-viewer.ts is not).
 */
import type { TaskRecord, TaskStatus } from "./types.ts";

// `blocked` is deliberately absent: it is a herdr *agent* state, not a
// TaskStatus (the blocked-routing work in §9/H5 is still undone). Listing it
// here only made the reader believe blocked children were treated as live —
// tsc caught it as a literal outside the union.
const LIVE_STATUSES: readonly TaskStatus[] = ["queued", "starting", "running", "retrying"];
const TERMINAL_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled", "orphaned"];

export function isActiveTask(status: TaskStatus): boolean {
  return LIVE_STATUSES.includes(status);
}

export function isTerminalTask(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function findTaskById(
  tasks: readonly TaskRecord[],
  idOrPrefix: string,
): TaskRecord | undefined {
  const value = idOrPrefix.trim();
  if (!value) return undefined;
  return tasks.find((task) => task.taskId === value)
    ?? tasks.find((task) => task.taskId.startsWith(value));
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
