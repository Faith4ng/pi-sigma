import { relative } from "node:path";
import { isTaskTerminal } from "./task-facts.ts";
import { TASK_STATUSES, type ChildFailureKind, type TaskRecord, type TaskStatus } from "./types.ts";

export interface SessionAttempt {
  number: number;
  total: number;
  status: TaskStatus;
  resumed: boolean;
  failureKind?: ChildFailureKind;
  promptUnconfirmed?: boolean;
}

interface AttemptLink {
  taskId: string;
  parentPath: string;
  path?: string;
  attempt: SessionAttempt;
}

/** History is for display only. Do not retain foreign tasks, prompts or raw errors. */
export type SessionAttemptIndex = ReadonlyMap<string, AttemptLink | null>;

export function indexSessionAttempts(tasks: readonly TaskRecord[]): SessionAttemptIndex {
  const links = new Map<string, AttemptLink | null>();
  for (const task of tasks) {
    if (typeof task.parentSessionPath !== "string" || !task.parentSessionPath) continue;
    const total = task.attempts.length;
    for (const [index, item] of task.attempts.entries()) {
      if (!item.sessionId || !TASK_STATUSES.includes(item.status)) continue;
      // A revived attempt reuses its transcript. Keep the latest outcome for
      // that file, but never guess between two tasks claiming the same ID.
      const previous = links.get(item.sessionId);
      if (previous === null || (previous && previous.taskId !== task.taskId)) {
        links.set(item.sessionId, null);
        continue;
      }
      const status = index + 1 === total && !isTaskTerminal(item.status) && isTaskTerminal(task.status)
        ? task.status : item.status;
      links.set(item.sessionId, {
        taskId: task.taskId, parentPath: task.parentSessionPath, path: item.sessionPath,
        attempt: {
          number: index + 1, total, status, resumed: !!item.resumed,
          failureKind: status === "failed" ? item.failureKind : undefined,
          // Older runners classified a missing delivery receipt as spawn_error.
          promptUnconfirmed: status === "failed" && item.failureKind === "spawn_error"
            && typeof item.error === "string" && item.error.startsWith("the task prompt never reached the child transcript"),
        },
      });
    }
  }
  return links;
}

export function matchSessionAttempt(
  index: SessionAttemptIndex | undefined,
  info: { id: string; path: string; parentSessionPath?: string },
  managed?: TaskRecord,
): SessionAttempt | undefined {
  const link = index?.get(info.id);
  if (!link || !info.parentSessionPath || relative(link.parentPath, info.parentSessionPath) !== "") return;
  if (link.path !== undefined && (typeof link.path !== "string" || relative(link.path, info.path) !== "")) return;
  if (managed ? link.taskId !== managed.taskId : !isTaskTerminal(link.attempt.status)) return;
  return link.attempt;
}

export function attemptLabel(attempt: SessionAttempt | undefined): string {
  if (!attempt) return "";
  const { number, total, status, resumed, failureKind } = attempt;
  if (total === 1 && status !== "failed" && !resumed) return "";
  const action = resumed ? "resume " : number > 1 ? "retry " : "";
  const outcome = status === "completed" ? "succeeded" : status;
  const cause = attempt.promptUnconfirmed ? "prompt unconfirmed" : failureKind?.replaceAll("_", " ");
  const reason = cause ? ` · ${cause}` : "";
  return `[${number}/${total} ${action}${outcome}${reason}]`;
}
