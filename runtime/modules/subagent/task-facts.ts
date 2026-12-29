import { parseSelfReport } from "./self-report.ts";
import type { TaskRecord, TaskResultFacts } from "./types.ts";

/**
 * A child process exists for these statuses. `queued` deliberately does not
 * qualify: a task waiting for a slot is starved by the queue, not stalled by
 * its child, and flagging it would blame the wrong thing.
 */
export function isChildActive(status: TaskRecord["status"]): boolean {
  return status === "starting" || status === "running" || status === "retrying";
}

export function isTaskActive(status: TaskRecord["status"]): boolean {
  return status === "queued" || isChildActive(status);
}

export function isTaskTerminal(status: TaskRecord["status"]): status is "completed" | "failed" | "cancelled" | "orphaned" {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "orphaned";
}

export function isUnreconciled(task: TaskRecord): boolean {
  return isTaskTerminal(task.status) && task.reconciled !== true;
}

export function followUpCounts(task: Pick<TaskRecord, "followUps">) {
  const followUps = task.followUps ?? [];
  return { followUps: followUps.length, unackedFollowUps: followUps.filter((entry) => !entry.ackedAt).length };
}

type AttemptClock = Pick<TaskRecord, "startedAt" | "finishedAt" | "attempts" | "revivedFrom">;

/** Only the very first attempt can share the lifetime start of a legacy task. */
export function attemptStart(task: AttemptClock): string | undefined {
  const attempt = task.attempts?.at(-1);
  if (task.revivedFrom && attempt?.attemptId === task.revivedFrom.attemptId) return undefined;
  if (task.revivedFrom || task.attempts?.length > 1) return attempt?.startedAt;
  return attempt?.startedAt ?? task.startedAt;
}

/**
 * Wall time of the *latest attempt*, not of the task's whole life.
 *
 * Measured on a live resumed turn: a continuation that took ~30s was pushed as
 * `completed (51m01s)`, because `task.startedAt` is assigned once with `??=`
 * and is never reset by revive — so the idle gap between two rounds got billed
 * to the second one. Any "how long did this take" surface must go through here
 * (the result push and the Job Board's activeForSeconds both did).
 */
export function attemptDurationSeconds(task: AttemptClock, now?: number): number | undefined {
  const startedAt = attemptStart(task);
  if (!startedAt) return undefined;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return undefined;
  const endedAt = task.attempts?.at(-1)?.finishedAt ?? task.finishedAt;
  const end = endedAt ? Date.parse(endedAt) : (now ?? Date.now());
  if (!Number.isFinite(end)) return undefined;
  return Math.max(0, Math.round((end - start) / 1000));
}

/** A queued or failed revive may still end with the previous round's attempt. */
export function taskResultFacts(task: TaskRecord): TaskResultFacts {
  const attempt = task.attempts.at(-1);
  const fallbackLines = (task.modelAdvances ?? []).map((advance) => {
    const plan = task.modelPlan;
    const fromIndex = plan?.tiers.findIndex((tier) => tier.model === advance.from) ?? -1;
    const toIndex = plan?.tiers.findIndex((tier) => tier.model === advance.to) ?? -1;
    const from = fromIndex >= 0 ? `tier ${fromIndex + 1} ${advance.from}` : advance.from;
    const to = toIndex >= 0 ? `tier ${toIndex + 1} ${advance.to}` : advance.to;
    return `[model fallback] ${advance.reason} — ${from} → ${to}`;
  });
  return {
    taskId: task.taskId,
    title: task.taskTitle,
    role: task.role,
    status: task.status,
    model: task.model,
    attemptNumber: task.attemptNumber,
    reviveCount: task.reviveCount ?? 0,
    elapsedSeconds: attemptDurationSeconds(task),
    selfReport: isTaskTerminal(task.status) && attempt?.attemptId !== task.revivedFrom?.attemptId
      ? parseSelfReport(attempt?.selfReport) : undefined,
    childSessionPath: task.childSessionPath,
    reportPath: task.reportPath,
    fallbackLines,
    error: task.error,
  };
}

type StalledView = Pick<TaskRecord, "status" | "stalled" | "stalledSinceAt" | "stalledThresholdSeconds">;

export function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/** F1: is a *live* child currently degraded? Never reads as true for a settled task. */
export function isStalled(task: StalledView): boolean {
  return task.stalled === true && isChildActive(task.status);
}

/** How long the silence has run so far, while `stalled` is set. */
export function stalledForSeconds(task: StalledView, now = Date.now()): number | undefined {
  if (!isStalled(task)) return undefined;
  const anchor = parseTime(task.stalledSinceAt);
  if (anchor === undefined) return undefined;
  return Math.max(0, Math.round((now - anchor) / 1_000));
}

/** H5 view of the waiting marker — see `isStalled` for the same per-attempt rule. */
type BlockedView = Pick<TaskRecord, "status" | "blockedSince">;

/**
 * F1's sibling: is a *live* child currently waiting for a human? Like a stall
 * this is an observation, not a status — a settled task can never read as
 * blocked, because the wait it reported died with it.
 */
export function isBlocked(task: BlockedView): boolean {
  return typeof task.blockedSince === "number" && Number.isFinite(task.blockedSince) && isChildActive(task.status);
}

/** How long the current wait has been up, computed at read time. */
export function blockedForSeconds(task: BlockedView, now = Date.now()): number | undefined {
  if (!isBlocked(task) || task.blockedSince === undefined) return undefined;
  return Math.max(0, Math.round((now - task.blockedSince) / 1_000));
}

/** `stalled: no activity for Ns`, recomputed at read time so the number keeps growing. */
export function stalledPhase(task: StalledView, now = Date.now()): string | undefined {
  const seconds = stalledForSeconds(task, now);
  if (seconds === undefined) return undefined;
  return stalledPhaseText(seconds, task.stalledThresholdSeconds);
}

export function stalledPhaseText(idleSeconds: number, thresholdSeconds?: number): string {
  return `stalled: no activity for ${idleSeconds}s${thresholdSeconds ? ` (idle threshold ${thresholdSeconds}s; reported, not killed)` : ""}`;
}

/** Both model status and the board describe the same live attempt at read time. */
export function taskActivity(task: TaskRecord, now = Date.now()) {
  const blocked = isBlocked(task);
  return {
    stalled: isStalled(task),
    stalledForSeconds: stalledForSeconds(task, now),
    stalledAfterSeconds: task.stalledThresholdSeconds,
    blocked,
    blockedForSeconds: blockedForSeconds(task, now),
    blockedKind: blocked ? task.blockedKind : undefined,
    blockedDetail: blocked ? task.blockedDetail : undefined,
  };
}
