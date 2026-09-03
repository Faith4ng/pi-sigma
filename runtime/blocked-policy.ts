/**
 * H5 (DESIGN-v2 §9) — 「blocked 等待真人」的纯规则。
 *
 * Deliberately free of `pi` and of any herdr transport (precedent:
 * `role-profile.ts`, `live-policy.ts`, `child/exec-policy.ts`): everything a
 * child pane needs in order to *decide* what to report lives here so it can be
 * driven from `node --test` without loading an agent, a terminal or a socket.
 * The pi-facing shell is `runtime/child/blocked-bridge.ts`.
 *
 * Why the waiting state is a **label** and not a herdr state (both facts
 * measured with `scripts/spike-blocked*.ts` against the live server, protocol
 * 20 / herdr 0.8.2):
 *
 *  1. A child's `pane.report_agent` `message` never reaches the parent. The
 *     bundled event schema has no `message` property on
 *     `pane.agent_status_changed` at all — the delivered payload was exactly
 *     `{agent, agent_status, pane_id, workspace_id}`. `state_labels` is the
 *     only per-state text that arrives, and it is written by
 *     `pane.report_metadata` (which a child process may call: measured
 *     accepted, and the label then read back on both the event and `pane get`).
 *  2. Flipping the herdr *state* to `blocked` and back produced `done` on 3 of
 *     4 measured release edges. `done` is terminal for the supervisor
 *     (`pane-runner.ts` `idle || done` → read the transcript → `missing_report`),
 *     so a released blocked episode can fail a live child that still has work
 *     in flight. We therefore never touch the lifecycle state machine: the wait
 *     is announced as metadata and *nothing else*.
 */
import { decodeBlockedLabel, encodeBlockedLabel } from "./herdr.ts";

/** The routing kinds a waiting child may announce. Wire format `sigma:<word>`. */
export const SIGMA_PERMISSION = "sigma:permission" as const;
export const SIGMA_PROMPT = "sigma:prompt" as const;
export type SigmaBlockedKind = typeof SIGMA_PERMISSION | typeof SIGMA_PROMPT;

/** The closed set a label may carry — an unknown `sigma:<word>` is *not* a wait. */
const SIGMA_BLOCKED_KINDS: readonly SigmaBlockedKind[] = [SIGMA_PERMISSION, SIGMA_PROMPT];

/**
 * What makes a wait a *permission* wait: the human is being asked to authorize
 * something outside the boundary the task already granted. Matched on the
 * dialog title only — pi's `kind` (`confirm`/`select`/…) carries no routing
 * information, and the Chinese wording is what sigma's own prompts use.
 */
const PERMISSION_TITLE = /authoriz|permission|approve|approval|outside|授权|越界|批准/i;

export function classifyPrompt(title: string | undefined): SigmaBlockedKind {
  return PERMISSION_TITLE.test(title ?? "") ? SIGMA_PERMISSION : SIGMA_PROMPT;
}

/**
 * The label text a child publishes for one dialog: `kind` first so the parent
 * can route without parsing prose, then the prompt's own identity.
 * `encodeBlockedLabel` (`herdr.ts`) flattens newlines and caps at 200 chars —
 * the cap is load-bearing, because this string travels through herdr's
 * metadata map and is displayed in a tab label.
 */
export function buildBlockedLabel(promptKind: string | undefined, title: string | undefined): string {
  const who = promptKind?.trim() || "prompt";
  const what = title?.replace(/\s+/g, " ").trim();
  return encodeBlockedLabel(classifyPrompt(title), what ? `${who} ${what}` : `${who} 等待真人回答`);
}

/** The same label read back: `{kind, detail}`, or all-null for "not waiting". */
export function decodeBlockedSignal(raw: unknown): { kind: SigmaBlockedKind | null; detail: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { kind: null, detail: "" };
  const { kind, text } = decodeBlockedLabel(raw);
  // `decodeBlockedLabel` types the prefix as a bare `string`: it accepts any
  // `sigma:<word>`. Re-check it against the two kinds we publish so a foreign
  // label (another extension's `sigma:something`) cannot raise a wait.
  const known = SIGMA_BLOCKED_KINDS.find((candidate) => candidate === kind);
  if (!known) return { kind: null, detail: "" };
  return { kind: known, detail: text.replace(/\s+/g, " ").trim() };
}

/**
 * The child's own pairing of pi's `ui_prompt_start` / `ui_prompt_end`.
 *
 * pi already merges nested dialogs into one outer start/end pair
 * (`runner.js`'s `uiPromptDepth`), but sigma must not *depend* on that: an
 * unbalanced pair (a handler that threw, an extension that opened a dialog and
 * never closed it) would otherwise strand the waiting state forever. So depth
 * is counted locally, only `0 → 1` announces and only `1 → 0` clears, and
 * `reset()` on `session_start` drops any inherited count — a new session is
 * evidence that nothing is open.
 */
export class BlockedPromptPairing {
  private depth = 0;

  get waiting(): boolean {
    return this.depth > 0;
  }

  /** Announce: returns the label to publish when this call opened the dialog. */
  enter(promptKind: string | undefined, title: string | undefined): string | null {
    this.depth += 1;
    return this.depth === 1 ? buildBlockedLabel(promptKind, title) : null;
  }

  /** Retire: returns true only when the last open dialog closed. */
  exit(): boolean {
    this.depth = this.depth > 0 ? this.depth - 1 : 0;
    return this.depth === 0;
  }

  /** Drop the count without announcing (the `session_start` cure). */
  reset(): number {
    const was = this.depth;
    this.depth = 0;
    return was;
  }
}

/** Parse a positive-integer env override, falling back on garbage. */
function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * How long a published label survives on the server without a refresh
 * (`ttl_ms`).
 *
 * This is not merely the crash backstop — it is the **retirement mechanism**.
 * Measured in `npm run probe:blocked`: a retire write from the pane's own
 * process (empty value, and even with `clear_state_labels: true`) is accepted
 * with `{"type":"ok"}` yet the previous text keeps coming back for the rest of
 * its TTL. `clear_state_labels` is therefore sent as an optimisation (a future
 * server may honour it, possibly when scoped by `applies_to_source`) and the
 * label's own expiry is what actually ends the wait — so the TTL also bounds
 * how long a stale `⏸` can survive a answered dialog.
 *
 * While a dialog really is open the bridge re-publishes (`shouldRefreshLabel`),
 * so a live wait never expires out from under the human; the renewal interval
 * must stay well under this value.
 */
export const DEFAULT_BLOCKED_LABEL_TTL_MS = 120_000;
export function blockedLabelTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.PI_SIGMA_BLOCKED_LABEL_TTL_MS, DEFAULT_BLOCKED_LABEL_TTL_MS);
}

/** Re-publish interval while a dialog stays open; must stay well under the TTL. */
export const DEFAULT_BLOCKED_LABEL_REFRESH_MS = 30_000;
export function blockedLabelRefreshMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.PI_SIGMA_BLOCKED_LABEL_REFRESH_MS, DEFAULT_BLOCKED_LABEL_REFRESH_MS);
}

/** True when the label has never been sent, or is old enough to renew. */
export function shouldRefreshLabel(
  now: number,
  lastPublishedAt: number | undefined,
  intervalMs: number = DEFAULT_BLOCKED_LABEL_REFRESH_MS,
): boolean {
  return lastPublishedAt === undefined || now - lastPublishedAt >= intervalMs;
}

/** Kill switch for the whole child-side bridge (`0` = off). */
export function blockedBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_SIGMA_BLOCKED_BRIDGE ?? "1").trim() !== "0";
}

/**
 * Notification rhythm for one waiting episode — the policy the stalled channel
 * already proved: report, report again on a budget, never act.
 *
 * `sentCount` is how many notices this exact episode (`blockedSince`) already
 * got, so the rule is a pure function of the clock: first notice immediate
 * (`since + 0 * repeat`), then one per `repeatMs`, then silence at `limit`.
 */
export const DEFAULT_BLOCKED_REPEAT_MS = 300_000;
export const DEFAULT_BLOCKED_NOTIFY_LIMIT = 6;

export function blockedRepeatMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.PI_SIGMA_BLOCKED_REPEAT_MS, DEFAULT_BLOCKED_REPEAT_MS);
}

/** `0` is a legal value: silence, with the waiting state still on the board. */
export function blockedNotifyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_SIGMA_BLOCKED_NOTIFY_LIMIT?.trim();
  if (raw === undefined || raw === "") return DEFAULT_BLOCKED_NOTIFY_LIMIT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_BLOCKED_NOTIFY_LIMIT;
}

export interface BlockedSchedule {
  fire: boolean;
  count: number;
  /** When the next notice becomes due; `Infinity` once the budget is spent. */
  nextAt: number;
}

export function blockedNoticeSchedule(input: {
  now: number;
  blockedSince: number;
  sentCount: number;
  repeatMs?: number;
  limit?: number;
}): BlockedSchedule {
  const repeatMs = input.repeatMs ?? DEFAULT_BLOCKED_REPEAT_MS;
  const limit = input.limit ?? blockedNotifyLimit();
  const count = Number.isFinite(input.sentCount) && input.sentCount > 0 ? Math.floor(input.sentCount) : 0;
  if (count >= limit) return { fire: false, count, nextAt: Number.POSITIVE_INFINITY };
  const dueAt = input.blockedSince + count * repeatMs;
  return { fire: input.now >= dueAt, count, nextAt: dueAt };
}

/** The tab-strip mark for "this child is waiting for a human". */
export const WAITING_MARK = "\u23f8";

/**
 * Add/remove the waiting mark **after** sigma's own leading mark.
 *
 * Keeping `σ` in position 1 is not cosmetic: `sweepDeadChildTabs()` and
 * `releaseTranscriptOwner()` recognise a sigma tab by its first character
 * (`/^[\u03c3\u2713\u21ba]/`), and a mark that pushed `σ` to position 2 would
 * turn every marked child tab invisible to the sweep that cleans up after a
 * dead parent.
 */
export function withWaitingMark(label: string): string {
  if (label.includes(WAITING_MARK)) return label;
  return label.length === 0 ? WAITING_MARK : `${label.slice(0, 1)}${WAITING_MARK}${label.slice(1)}`;
}

export function withoutWaitingMark(label: string): string {
  return label.replace(WAITING_MARK, "");
}
