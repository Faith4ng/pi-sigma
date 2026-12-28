/**
 * P2 item 3: when a child's push is suppressed because the parent session
 * changed under us, the report no longer vanishes silently — the user gets
 * exactly one desktop notification per (kind, taskId) pointing at the Job
 * Board.
 *
 * Deliberately NOT notified: `pushSuppressed` in extension.ts (the parent consumed
 * the report through `subagent_status`) — that is the designed delivery path,
 * not a loss. The session-switch suppressions are the only cases where a
 * terminal report or a stalled observation is left unreconciled with no
 * agent-visible signal.
 *
 * The notification is best-effort bystander code under the same contract as
 * `runtime/sigma/timer-guard.ts`: herdr unavailable, socket errors, or a throwing
 * notify callback are caught and reported to stderr — never rethrown into the
 * push main path that produced the suppression in the first place.
 */
import {
  blockedNoticeSchedule,
  blockedNotifyLimit,
  blockedRepeatMs,
} from "./blocked-policy.ts";
import { reportSuppressed } from "../../sigma/timer-guard.ts";
import type { BlockedEpisodeRef } from "./types.ts";

/** Suppression branches that strand a report/observation in another session. */
export type SuppressedPushKind = "terminal" | "stalled" | "interrupt";

/** Mirrors `Herdr.notify`'s sound parameter so extension.ts can wire it directly. */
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

/** The ledger key for one waiting episode: `(taskId, blockedSince)` as a string. */
function blockedEpisodeKey(taskId: string, blockedSince: number): string {
  return `${taskId}\u0000${blockedSince}`;
}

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
 *
 * **Lifecycle, not capacity.** The ledgers below (`spent`, `episodeRhythm`) are
 * kept only for the episodes the owning `TaskManager` reports as *currently
 * active* via `retainEpisodes`. An episode's budget and frozen rhythm are
 * released the moment the wait ends — a label clear, a cancel, a completed or
 * failed attempt, a retry, a revive — instead of being evicted by a FIFO cap.
 * This is what keeps an active wait's budget from being reset (which would
 * re-notify a human who already saw it) and keeps the zero-budget case from
 * leaking one silent row per wait forever. There is deliberately **no**
 * count-based eviction: 256 simultaneous live waits must all be retained.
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
  /**
   * The authoritative identity of every wait that is still up, as published by
   * the owning manager. A `notifyWaiting` for anything outside this set is a
   * late callback for an episode that has already ended and is dropped (never
   * notified, never re-tracked).
   */
  private activeEpisodes = new Set<string>();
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
    return this.spent.get(blockedEpisodeKey(taskId, blockedSince)) ?? 0;
  }

  /**
   * How many waiting episodes this notifier is currently remembering — the
   * larger of the budget ledger and the frozen-rhythm ledger. A row is created
   * on an episode's first *valid* `notifyWaiting` call (the frozen-rhythm
   * ledger), so this counts the still-active episodes that have been synced
   * *and* notified at least once; an active episode that has not yet had its
   * first notify, and one whose wait has ended and been released by
   * `retainEpisodes`, are both uncounted. A diagnostic seam rather than a bound
   * assertion now that count-based eviction is gone (same posture as
   * `sentCount`).
   */
  trackedEpisodeCount(): number {
    return Math.max(this.spent.size, this.episodeRhythm.size);
  }

  /**
   * Reconcile the ledgers with the manager's authoritative active set: keep
   * `(taskId, blockedSince)` rows for every episode in `active`, drop every row
   * for an episode that is no longer there. Idempotent, and it deliberately
   * does **not** pre-create `episodeRhythm` rows: a wait's settings are captured
   * on its first *valid* notice, not at sync time.
   *
   * This is the only place rows are released. Because the manager publishes the
   * active set through `emitChange` (persist/terminal/cancel/removal) *before*
   * any notify callback runs, a late notification for an ended episode is
   * impossible: the episode is removed from `activeEpisodes` first and rejected
   * below.
   */
  retainEpisodes(active: readonly BlockedEpisodeRef[]): void {
    const next = new Set<string>();
    for (const episode of active) next.add(blockedEpisodeKey(episode.taskId, episode.blockedSince));
    this.activeEpisodes = next;
    for (const key of [...this.spent.keys()]) {
      if (!next.has(key)) this.spent.delete(key);
    }
    for (const key of [...this.episodeRhythm.keys()]) {
      if (!next.has(key)) this.episodeRhythm.delete(key);
    }
  }

  /**
   * Fire one notice if and only if the episode is still active and its rhythm is
   * due. Returns true when a notify attempt was made (and therefore accounted
   * for).
   */
  notifyWaiting(notice: BlockedWaitNotice): boolean {
    const key = blockedEpisodeKey(notice.taskId, notice.blockedSince);
    // Late callback for a wait that already ended: the authoritative set is the
    // gate. Drop it *before* freezing a rhythm or spending anything, so an
    // ended episode can neither be re-notified nor resurrected in the ledgers.
    if (!this.activeEpisodes.has(key)) return false;
    // Freeze the rhythm on the episode's first valid notice; reuse it for later
    // beats. Every active episode — including a zero-budget one — gets its row
    // here so a settings edit mid-episode can never reshuffle a wait that
    // already exists (the freeze contract). The row is released by
    // `retainEpisodes` the moment the wait ends: that is the leak fix, not a
    // count-based trim.
    let rhythm = this.episodeRhythm.get(key);
    if (!rhythm) {
      rhythm = {
        repeatMs: this.repeatMs ?? blockedRepeatMs(),
        limit: this.limit ?? blockedNotifyLimit(),
      };
      this.episodeRhythm.set(key, rhythm);
    }
    if (rhythm.limit <= 0) {
      // "The wait stays on the board and is never reported on the desktop". No
      // beat is ever sent, so no `spent` row is written; the frozen rhythm row
      // lives exactly as long as the wait is active and is released by
      // `retainEpisodes` when it ends.
      return false;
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
    try {
      this.notify(blockedWaitTitle(notice), blockedWaitBody(notice), "request");
    } catch (error) {
      reportSuppressed(`blocked-wait desktop notice (${notice.taskId.slice(0, 8)})`, error);
    }
    return true;
  }
}
