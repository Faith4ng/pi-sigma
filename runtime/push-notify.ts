/**
 * P2 item 3: when a child's push is suppressed because the parent session
 * changed under us, the report no longer vanishes silently — the user gets
 * exactly one desktop notification per (kind, taskId) pointing at the Job
 * Board.
 *
 * Deliberately NOT notified: `pushSuppressed` in main.ts (the parent consumed
 * the report through `subagent_status`) — that is the designed delivery path,
 * not a loss. The session-switch suppressions are the only cases where a
 * terminal report or a stalled observation is left unreconciled with no
 * agent-visible signal.
 *
 * The notification is best-effort bystander code under the same contract as
 * `runtime/timer-guard.ts`: herdr unavailable, socket errors, or a throwing
 * notify callback are caught and reported to stderr — never rethrown into the
 * push main path that produced the suppression in the first place.
 */
import { reportSuppressed } from "./timer-guard.ts";

/** The two suppression branches that strand a report/observation on the board. */
export type SuppressedPushKind = "terminal" | "stalled";

/** Mirrors `Herdr.notify`'s sound parameter so main.ts can wire it directly. */
export type NotifySound = "none" | "done" | "request";

export type NotifyFn = (title: string, body?: string, sound?: NotifySound) => void;

export interface SuppressedPushNotice {
  kind: SuppressedPushKind;
  role: string;
  taskId: string;
}

export function suppressedPushTitle(notice: SuppressedPushNotice): string {
  return `Pi Sigma ${notice.role} ${notice.taskId.slice(0, 8)}: report not pushed`;
}

export function suppressedPushBody(notice: SuppressedPushNotice): string {
  const what = notice.kind === "terminal"
    ? "The child's terminal report is kept on the Job Board (the session switched, so it was not pushed)."
    : "The child's stalled observation is kept on the Job Board (the session switched, so it was not pushed).";
  return `${what} Retrieve it with subagent_status using the taskId prefix ${notice.taskId.slice(0, 8)}.`;
}

/**
 * One-shot desktop notices for suppressed pushes. Dedupe is in-process by
 * (kind, taskId) — at most one attempt per kind per task, whether or not herdr
 * accepted it, so a flapping socket can never turn into notification spam.
 */
export class SuppressedPushNotifier {
  private readonly attempted = new Set<string>();
  private readonly notify: NotifyFn;

  constructor(notify: NotifyFn) {
    this.notify = notify;
  }

  /**
   * Fire the one-shot desktop notice. Returns true when this call was the
   * first attempt for (kind, taskId) — dedupe is recorded before notify is
   * touched, so even a throwing callback is counted as attempted.
   */
  notifySuppressed(notice: SuppressedPushNotice): boolean {
    const key = `${notice.kind}\u0000${notice.taskId}`;
    if (this.attempted.has(key)) return false;
    this.attempted.add(key);
    try {
      this.notify(suppressedPushTitle(notice), suppressedPushBody(notice), "request");
    } catch (error) {
      reportSuppressed(`suppressed-push desktop notice (${notice.kind} ${notice.taskId.slice(0, 8)})`, error);
    }
    return true;
  }
}
