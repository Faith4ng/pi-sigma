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
import {
  blockedNoticeSchedule,
  blockedNotifyLimit,
  blockedRepeatMs,
} from "./blocked-policy.ts";
import { reportSuppressed } from "./timer-guard.ts";

/** Suppression branches that strand a report/observation in another session. */
export type SuppressedPushKind = "terminal" | "stalled" | "interrupt";

/** Mirrors `Herdr.notify`'s sound parameter so main.ts can wire it directly. */
export type NotifySound = "none" | "done" | "request";

export type NotifyFn = (title: string, body?: string, sound?: NotifySound) => void;

export interface SuppressedPushNotice {
  kind: SuppressedPushKind;
  role: string;
  taskId: string;
  /** Per-episode identity for repeatable observations such as manual ESC. */
  episodeKey?: string;
}

export function suppressedPushTitle(notice: SuppressedPushNotice): string {
  return `Pi Sigma ${notice.role} ${notice.taskId.slice(0, 8)}: report not pushed`;
}

export function suppressedPushBody(notice: SuppressedPushNotice): string {
  const what = notice.kind === "terminal"
    ? "The child's terminal report is kept on the Job Board (the session switched, so it was not pushed)."
    : notice.kind === "stalled"
      ? "The child's stalled observation is kept on the Job Board (the session switched, so it was not pushed)."
      : "The child's interruption notice could not wake its parent because the active session switched.";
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
   * first attempt for (kind, taskId, episodeKey) — dedupe is recorded before notify is
   * touched, so even a throwing callback is counted as attempted.
   */
  notifySuppressed(notice: SuppressedPushNotice): boolean {
    const key = `${notice.kind}\u0000${notice.taskId}\u0000${notice.episodeKey ?? "task"}`;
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

/**
 * H5 (DESIGN-v2 §9) — "a child is waiting for a human".
 *
 * The second notice channel, deliberately a **separate class** rather than a
 * third `SuppressedPushKind`: the suppressed-push channel is one-shot per
 * (kind, taskId) and about a report that got stranded, while a wait is a live
 * episode that has to be re-reported on a budget and then go quiet. Sharing the
 * class would have changed the meaning of `SuppressedPushKind`, which existing
 * tests pin to exactly `"terminal" | "stalled"`.
 *
 * Rhythm (pure rule in `blocked-policy.ts#blockedNoticeSchedule`, env in
 * `notifications.blockedRepeatMs` / `notifications.blockedNotifyLimit`): the first
 * notice of an episode fires immediately, then one per 5 minutes, and after 6
 * notices this episode is never mentioned again. **Silence is not resolution**
 * — the waiting marker stays on the Job Board and the `⏸` stays on the tab
 * until the child's own label goes away; nothing here cancels, answers or
 * approves anything. The parent's only power over a child is `x` in `/live`.
 *
 * The dedupe key is `${taskId}\u0000${blockedSince}` and *not* `taskId`, because
 * `blockedSince` is the identity of one episode (`types.ts`): a second dialog
 * must get a fresh budget instead of inheriting the first one's spent count.
 */
export interface BlockedWaitNotice {
  role: string;
  taskId: string;
  /** Start of *this* wait (ms epoch) — the episode identity, see above. */
  blockedSince: number;
  /** `sigma:permission` / `sigma:prompt`, when the label carried one. */
  kind?: string;
  /** The label body: what the child is asking the human. */
  detail?: string;
  /** How long the wait has been up, from the caller's clock. */
  waitingSeconds?: number;
}

/** Episode keys tracked before the map is trimmed (insertion order). */
const MAX_TRACKED_BLOCKED_EPISODES = 256;

export function blockedWaitTitle(notice: BlockedWaitNotice): string {
  return `⏸ Pi Sigma ${notice.role} ${notice.taskId.slice(0, 8)}: 等待真人回答`;
}

/**
 * The text the human reads. It carries the child's own label verbatim and says
 * where to answer it. Note what is *not* said: no "the parent will approve",
 * no "auto-accepted" — sigma cannot and does not answer a child's dialog, and a
 * wait that is left alone stays a wait (the parent's only action is cancel).
 */
export function blockedWaitBody(notice: BlockedWaitNotice): string {
  const prefix = notice.taskId.slice(0, 8);
  const ask = notice.detail?.trim() || notice.kind?.trim() || "(标签无正文)";
  const waited = notice.waitingSeconds !== undefined ? `，已等待 ${notice.waitingSeconds}s` : "";
  return `孩子停在对话框上等真人${waited}。\n\n${ask}\n\n进入 tab 处理：/live ${prefix}（父侧可取消；打断权拒绝 blocked，批准权仍只在真人，不会代答、代批）。`;
}

export interface BlockedWaitNotifierOptions {
  /** Repeat interval; defaults to `notifications.blockedRepeatMs` (300s). */
  repeatMs?: number;
  /** Notices per episode before silence; defaults to `notifications.blockedNotifyLimit` (6). `0` = never notify. */
  limit?: number;
  /** Clock seam, so the rhythm is testable without sleeping. */
  now?: () => number;
}

/**
 * Repeating desktop notices for one waiting episode, with a per-episode budget.
 *
 * Same bystander contract as `SuppressedPushNotifier`: the budget is spent
 * **before** `notify` is touched ("先记账后通知"), so a throwing or flapping
 * notify callback can never turn a wait into a notification storm, and it can
 * never throw back into the supervision tick that only meant to report. Call it
 * as often as you like — `blockedNoticeSchedule` decides.
 */
export class BlockedWaitNotifier {
  /** episode key → notices already spent on it. */
  private readonly spent = new Map<string, number>();
  private readonly notify: NotifyFn;
  private readonly repeatMs: number | undefined;
  private readonly limit: number | undefined;
  /**
   * Rhythm anchored at the first notice of an episode. A settings edit made
   * mid-episode must not reshuffle already-sent beats, so the schedule uses the
   * values captured when this episode opened, not the current ones.
   */
  private readonly episodeRhythm = new Map<string, { repeatMs: number; limit: number }>();
  private readonly now: () => number;

  constructor(notify: NotifyFn, options: BlockedWaitNotifierOptions = {}) {
    this.notify = notify;
    // Left undefined when the caller does not pin them: each episode then reads
    // the live settings, so an edit applies to the next episode without a reload.
    this.repeatMs = options.repeatMs;
    this.limit = options.limit;
    this.now = options.now ?? Date.now;
  }

  /** How many notices this exact episode has already spent (test/diagnostic seam). */
  sentCount(taskId: string, blockedSince: number): number {
    return this.spent.get(`${taskId}\u0000${blockedSince}`) ?? 0;
  }

  /**
   * Fire one notice if and only if the episode's rhythm is due. Returns true
   * when a notify attempt was made (and therefore accounted for).
   */
  notifyWaiting(notice: BlockedWaitNotice): boolean {
    const key = `${notice.taskId}\u0000${notice.blockedSince}`;
    // Freeze the rhythm on the episode's first beat; reuse it for later beats.
    let rhythm = this.episodeRhythm.get(key);
    if (!rhythm) {
      rhythm = {
        repeatMs: this.repeatMs ?? blockedRepeatMs(),
        limit: this.limit ?? blockedNotifyLimit(),
      };
      this.episodeRhythm.set(key, rhythm);
    }
    const schedule = blockedNoticeSchedule({
      // A caller that passes an explicit `now` wins: it is the same clock the
      // marker was raised with, so a test tick cannot be made due by two
      // different times.
      now: this.now(),
      blockedSince: notice.blockedSince,
      sentCount: this.spent.get(key) ?? 0,
      repeatMs: rhythm.repeatMs,
      limit: rhythm.limit,
    });
    if (!schedule.fire) return false;
    // Accounted for first: even a notify that throws has spent this slot.
    this.spent.set(key, schedule.count + 1);
    this.trim();
    try {
      this.notify(blockedWaitTitle(notice), blockedWaitBody(notice), "request");
    } catch (error) {
      reportSuppressed(`blocked-wait desktop notice (${notice.taskId.slice(0, 8)})`, error);
    }
    return true;
  }

  /**
   * Episodes are keyed by (taskId, blockedSince) and are never revisited once
   * their budget is spent, so a very long-lived parent could accumulate them.
   * Map iteration order is insertion order, so dropping from the front removes
   * the oldest episodes — the ones whose tasks have long since settled.
   */
  private trim(): void {
    while (this.spent.size > MAX_TRACKED_BLOCKED_EPISODES) {
      const oldest = this.spent.keys().next();
      if (oldest.done) return;
      this.spent.delete(oldest.value);
      // Keep the anchored rhythm bounded alongside the budget bookkeeping.
      this.episodeRhythm.delete(oldest.value);
    }
  }
}
