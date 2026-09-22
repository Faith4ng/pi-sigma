/**
 * H5 (DESIGN-v2 §9) — 「blocked 等真人」.
 *
 * Everything asserted here is the *reporting* half of a wait: how a child's
 * dialog is classified, what text reaches the parent, how the two ends stay
 * paired, and how often the human may be told about it. Nothing here may cancel,
 * interrupt, answer or approve — and the tests are written so that a change
 * which turns a wait into an action would have to delete them.
 *
 * The rules live in `runtime/blocked-policy.ts` (pure) and
 * `runtime/push-notify.ts#BlockedWaitNotifier` (the one class with a clock);
 * the transport is `runtime/child/blocked-bridge.ts` and is covered by
 * `npm run probe:blocked`, not by unit tests.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BlockedPromptPairing,
  DEFAULT_BLOCKED_LABEL_TTL_MS,
  DEFAULT_BLOCKED_LABEL_REFRESH_MS,
  DEFAULT_BLOCKED_NOTIFY_LIMIT,
  DEFAULT_BLOCKED_REPEAT_MS,
  SIGMA_PERMISSION,
  SIGMA_PROMPT,
  blockedBridgeEnabled,
  blockedLabelRefreshMs,
  blockedLabelTtlMs,
  blockedNoticeSchedule,
  blockedNotifyLimit,
  blockedRepeatMs,
  buildBlockedLabel,
  classifyPrompt,
  decodeBlockedSignal,
  shouldRefreshLabel,
  withWaitingMark,
  withoutWaitingMark,
} from "../runtime/blocked-policy.ts";
import { encodeBlockedLabel } from "../runtime/herdr.ts";
import {
  BlockedWaitNotifier,
  blockedWaitBody,
  blockedWaitTitle,
  type BlockedWaitNotice,
} from "../runtime/push-notify.ts";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../runtime/settings.ts";
import { isolateAgentDir, resetSettingsFile } from "./isolate-agent-dir.ts";

// The rhythm knobs now resolve through the settings layer, so the developer's
// real pi-sigma.json must not decide this suite's defaults.
isolateAgentDir();

// ─────────────────────────────────────────────────── classification (D1) ────

test("a dialog that asks to go outside the granted boundary is a permission wait", () => {
  for (const title of [
    "Authorize a path outside the authorized roots?",
    "Allow writing outside the workspace?",
    "Permission required: /etc/passwd",
    "Approve this extra read root?",
    "是否授权越界写入？",
    "确认批准该目录？",
  ]) {
    assert.equal(classifyPrompt(title), SIGMA_PERMISSION, title);
  }
});

test("an ordinary question is a prompt wait, not a permission wait", () => {
  for (const title of [
    "Which of the two reports should I keep?",
    "Confirm the retry model",
    undefined,
    "",
    "继续吗？",
  ]) {
    assert.equal(classifyPrompt(title), SIGMA_PROMPT, String(title));
  }
});

test("the kind is the FIRST token of the wire label, so the parent routes without parsing prose", () => {
  const label = buildBlockedLabel("confirm", "Authorize a path outside the workspace?");
  assert.equal(label.startsWith(`${SIGMA_PERMISSION} `), true, label);
  const decoded = decodeBlockedSignal(label);
  assert.equal(decoded.kind, SIGMA_PERMISSION);
  assert.match(decoded.detail, /Authorize a path outside the workspace\?/);
});

// ─────────────────────────────────────────────────── label encoding (D3) ─────

test("a label is one line, capped at 200 characters, and survives the round trip", () => {
  const label = encodeBlockedLabel(SIGMA_PROMPT, `line one\n\n  line two  \n`);
  assert.equal(label.includes("\n"), false, label);
  assert.equal(label, "sigma:prompt line one line two");

  const long = encodeBlockedLabel(SIGMA_PERMISSION, "x".repeat(500));
  assert.equal(long.length, 200, "the cap is load-bearing: this string is a tab label");
  assert.equal(long.startsWith(`${SIGMA_PERMISSION} `), true);
});

test("the dialog's own newlines are flattened before the cap is applied", () => {
  const label = buildBlockedLabel("select", `first\n${"y".repeat(400)}\nlast`);
  assert.equal(label.includes("\n"), false);
  assert.equal(label.length, 200);
});

test("a label with no title still announces a wait", () => {
  const decoded = decodeBlockedSignal(buildBlockedLabel("prompt", undefined));
  assert.equal(decoded.kind, SIGMA_PROMPT);
  assert.match(decoded.detail, /等待真人回答/);
});

test("no label, an empty label and a foreign label all read as \"not waiting\"", () => {
  for (const raw of [undefined, null, "", "   ", "idle", "sigma:unknown something"]) {
    const decoded = decodeBlockedSignal(raw);
    assert.equal(decoded.kind, null, String(raw));
    assert.equal(decoded.detail, "", String(raw));
  }
});

// ────────────────────────────────────────────────── pairing (D2, child side) ─

test("only the outermost dialog announces, and only the last one closing retires", () => {
  const pairing = new BlockedPromptPairing();
  assert.equal(pairing.waiting, false);

  const outer = pairing.enter("confirm", "Authorize a path outside the roots?");
  assert.ok(outer, "the first dialog announces");
  assert.equal(pairing.enter("select", "Which one?"), null, "a nested dialog does not re-announce");
  assert.equal(pairing.waiting, true);

  assert.equal(pairing.exit(), false, "the inner dialog closing is not the end of the wait");
  assert.equal(pairing.waiting, true);
  assert.equal(pairing.exit(), true, "the outermost close retires it");
  assert.equal(pairing.waiting, false);
});

test("an unbalanced pair cannot drive the count negative, and a session reset drops it", () => {
  const pairing = new BlockedPromptPairing();
  pairing.enter("confirm", "Authorize?");
  pairing.exit();
  assert.equal(pairing.exit(), true, "an extra end reads as 'already not waiting', never as -1");
  assert.equal(pairing.waiting, false);

  pairing.enter("confirm", "Authorize?");
  pairing.enter("select", "Which one?");
  assert.equal(pairing.reset(), 2, "reset reports what it dropped, so the caller knows to retire");
  assert.equal(pairing.waiting, false);
  assert.equal(pairing.exit(), true);
});

// ─────────────────────────────────────────────────── label TTL / refresh (D3) ─

test("the label TTL is short on purpose and env-overridable", () => {
  assert.equal(blockedLabelTtlMs({}), DEFAULT_BLOCKED_LABEL_TTL_MS);
  assert.equal(blockedLabelTtlMs({ PI_SIGMA_BLOCKED_LABEL_TTL_MS: "60000" }), 60_000);
  // A refresh must always fit inside the TTL, or a live wait could expire.
  assert.ok(blockedLabelRefreshMs({}) < blockedLabelTtlMs({}));
  assert.equal(blockedLabelTtlMs({ PI_SIGMA_BLOCKED_LABEL_TTL_MS: "garbage" }), DEFAULT_BLOCKED_LABEL_TTL_MS);
  assert.equal(blockedLabelTtlMs({ PI_SIGMA_BLOCKED_LABEL_TTL_MS: "-1" }), DEFAULT_BLOCKED_LABEL_TTL_MS);
  assert.equal(blockedLabelRefreshMs({ PI_SIGMA_BLOCKED_LABEL_REFRESH_MS: "1000" }), 1_000);
});

test("a label is republished when it has never gone out or has aged past the interval", () => {
  assert.equal(shouldRefreshLabel(1_000, undefined), true, "never published");
  assert.equal(shouldRefreshLabel(1_000 + DEFAULT_BLOCKED_LABEL_REFRESH_MS - 1, 1_000), false, "still fresh");
  assert.equal(shouldRefreshLabel(1_000 + DEFAULT_BLOCKED_LABEL_REFRESH_MS, 1_000), true, "exactly at the interval renews");
  // The interval is never pinned as a number here: the default is tunable, and
  // what must not drift is its relationship to the TTL. Retirement is TTL-bounded
  // (herdr ignores explicit clears), so a live wait that misses renewals would
  // flap its `⏸` — the TTL has to leave room for several renewals.
  assert.ok(DEFAULT_BLOCKED_LABEL_REFRESH_MS * 3 < DEFAULT_BLOCKED_LABEL_TTL_MS, "TTL covers ≥ 3 renewals");
});

test("the bridge has a kill switch and is on by default", () => {
  assert.equal(blockedBridgeEnabled({}), true);
  assert.equal(blockedBridgeEnabled({ PI_SIGMA_BLOCKED_BRIDGE: "0" }), false);
  assert.equal(blockedBridgeEnabled({ PI_SIGMA_BLOCKED_BRIDGE: "1" }), true);
});

// ─────────────────────────────────────────────────── notify rhythm (D/D4) ────

const SINCE = 1_700_000_000_000;

test("the default rhythm is: immediate, every 5 minutes, silent after 6", () => {
  assert.equal(DEFAULT_BLOCKED_REPEAT_MS, 300_000);
  assert.equal(DEFAULT_BLOCKED_NOTIFY_LIMIT, 6);

  // First notice: immediate, at the moment the wait is raised.
  assert.equal(blockedNoticeSchedule({ now: SINCE, blockedSince: SINCE, sentCount: 0 }).fire, true);
  // Not yet due.
  assert.equal(blockedNoticeSchedule({ now: SINCE + 299_000, blockedSince: SINCE, sentCount: 1 }).fire, false);
  assert.equal(
    blockedNoticeSchedule({ now: SINCE + 299_000, blockedSince: SINCE, sentCount: 1 }).nextAt,
    SINCE + DEFAULT_BLOCKED_REPEAT_MS,
    "the schedule tells the caller when to come back",
  );
  // Second notice: one repeat later, then one per repeat.
  assert.equal(blockedNoticeSchedule({ now: SINCE + 300_000, blockedSince: SINCE, sentCount: 1 }).fire, true);
  assert.equal(blockedNoticeSchedule({ now: SINCE + 1_500_000, blockedSince: SINCE, sentCount: 5 }).fire, true);
  // Budget spent: silence, and no future due time to poll for.
  const spent = blockedNoticeSchedule({ now: SINCE + 10_000_000, blockedSince: SINCE, sentCount: 6 });
  assert.equal(spent.fire, false);
  assert.equal(spent.nextAt, Number.POSITIVE_INFINITY);
});

test("the rhythm knobs come from the settings file and tolerate garbage", () => {
  assert.equal(blockedRepeatMs(), DEFAULT_BLOCKED_REPEAT_MS);
  assert.equal(blockedNotifyLimit(), DEFAULT_BLOCKED_NOTIFY_LIMIT);
  const write = (patch: { repeatMs?: unknown; limit?: unknown }) => {
    const current = loadSettings().settings;
    if (patch.repeatMs !== undefined) (current.notifications as { blockedRepeatMs: unknown }).blockedRepeatMs = patch.repeatMs;
    if (patch.limit !== undefined) (current.notifications as { blockedNotifyLimit: unknown }).blockedNotifyLimit = patch.limit;
    saveSettings(current);
    invalidateSettingsCache();
  };
  write({ repeatMs: 1_000 });
  assert.equal(blockedRepeatMs(), 1_000);
  write({ repeatMs: "nope" });
  assert.equal(blockedRepeatMs(), DEFAULT_BLOCKED_REPEAT_MS, "junk falls back, never propagates");
  write({ limit: 2 });
  assert.equal(blockedNotifyLimit(), 2);
  // `0` is a legal value: no notices at all, the wait still on the board.
  write({ limit: 0 });
  assert.equal(blockedNotifyLimit(), 0);
  write({ limit: -3 });
  assert.equal(blockedNotifyLimit(), 0, "a negative budget clamps to the legal floor");
  resetSettingsFile();
});

/** A clock the test owns, so a 5-minute beat costs nothing. */
function fakeClock(start = SINCE): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface Sent {
  title: string;
  body?: string;
  sound?: string;
}

function recorder(): { sent: Sent[]; notify: (title: string, body?: string, sound?: string) => void } {
  const sent: Sent[] = [];
  return {
    sent,
    notify: (title, body, sound) => {
      sent.push({ title, body, sound });
    },
  };
}

const waiting = (overrides: Partial<BlockedWaitNotice> = {}): BlockedWaitNotice => ({
  role: "fixer",
  taskId: "8ee75e3f-bb97-4146-873c-317693ad6645",
  blockedSince: SINCE,
  kind: SIGMA_PERMISSION,
  detail: "confirm Authorize a path outside the authorized roots?",
  waitingSeconds: 0,
  ...overrides,
});

test("one episode gets exactly one immediate notice, then one per beat, then silence", () => {
  const clock = fakeClock();
  const { sent, notify } = recorder();
  const notifier = new BlockedWaitNotifier(notify, { now: clock.now });

  // The raise, and every supervision tick that lands before the first beat.
  assert.equal(notifier.notifyWaiting(waiting()), true);
  for (const _ of [0, 1, 2, 3]) assert.equal(notifier.notifyWaiting(waiting()), false);
  clock.advance(60_000);
  assert.equal(notifier.notifyWaiting(waiting()), false, "60s in is not a beat");
  assert.equal(sent.length, 1);

  // The tick keeps knocking; the notifier decides when a beat is due.
  for (let beat = 1; beat <= 5; beat += 1) {
    clock.advance(DEFAULT_BLOCKED_REPEAT_MS);
    assert.equal(notifier.notifyWaiting(waiting()), true, `beat ${beat}`);
  }
  assert.equal(sent.length, DEFAULT_BLOCKED_NOTIFY_LIMIT, "6 notices per episode, including the first");

  // Silence: never again for *this* episode, however long it waits.
  for (let tick = 0; tick < 40; tick += 1) {
    clock.advance(DEFAULT_BLOCKED_REPEAT_MS);
    assert.equal(notifier.notifyWaiting(waiting()), false, "a spent budget stays spent");
  }
  assert.equal(sent.length, DEFAULT_BLOCKED_NOTIFY_LIMIT);
});

test("the budget is per episode: a second wait gets a fresh one", () => {
  const clock = fakeClock();
  const { sent, notify } = recorder();
  const notifier = new BlockedWaitNotifier(notify, { now: clock.now, limit: 1 });

  assert.equal(notifier.notifyWaiting(waiting()), true);
  assert.equal(notifier.notifyWaiting(waiting()), false, "episode 1 is spent");
  clock.advance(10_000);
  // A new episode starts *now* — `blockedSince` is its identity, and it must be
  // the clock the notice is judged against, not the previous episode's start.
  const episodeTwo = waiting({ blockedSince: clock.now(), waitingSeconds: 0 });
  assert.equal(notifier.notifyWaiting(episodeTwo), true, "episode 2 is a new key, not the old count");
  assert.equal(sent.length, 2);
});

test("a limit of 0 means the wait is reported on the board but never on the desktop", () => {
  const { sent, notify } = recorder();
  const notifier = new BlockedWaitNotifier(notify, { now: fakeClock().now, limit: 0 });
  assert.equal(notifier.notifyWaiting(waiting()), false);
  assert.equal(sent.length, 0);
});

test("the notice names the role, the 8-char taskId, the label body and where to answer", () => {
  const { sent, notify } = recorder();
  new BlockedWaitNotifier(notify, { now: fakeClock().now }).notifyWaiting(waiting({ waitingSeconds: 42 }));
  assert.equal(sent.length, 1);
  const { title, body, sound } = sent[0];
  assert.match(title, /fixer/);
  assert.match(title, /8ee75e3f/);
  assert.doesNotMatch(title, /8ee75e3f-bb97/, "never the full uuid: the tab and /live speak in prefixes");
  assert.equal(sound, "request", "a wait is a request, not a completion ding");

  assert.match(body ?? "", /fixer|8ee75e3f/);
  assert.match(body ?? "", /Authorize a path outside the authorized roots\?/, "the child's own words are carried verbatim");
  assert.match(body ?? "", /进入 tab 处理：\/live 8ee75e3f/);
  assert.match(body ?? "", /已等待 42s/);
  assert.equal((body ?? "").includes("\n"), true, "the label sits on its own line");
});

test("the text never promises a parent-side answer or approval", () => {
  const notice = waiting();
  const text = `${blockedWaitTitle(notice)}\n${blockedWaitBody(notice)}`;
  for (const forbidden of [/父代批准/, /父侧批准/, /父侧会批/, /自动同意/, /自动批准/, /已代你回答/, /auto-?approv/i, /parent approved/i]) {
    assert.doesNotMatch(text, forbidden, text);
  }
  // What it does say: the human is the only way out, and the parent's power is cancel.
  assert.match(text, /等待真人|等真人/);
  assert.match(text, /取消/);
});

test("a throwing notify callback is accounted for and swallowed, never rethrown", () => {
  const calls: number[] = [];
  const notifier = new BlockedWaitNotifier(
    () => {
      calls.push(calls.length);
      throw new Error("herdr unavailable: HERDR_ENV is not 1");
    },
    { now: fakeClock().now, limit: 6 },
  );
  assert.equal(notifier.notifyWaiting(waiting()), true, "the attempt is reported as made");
  assert.equal(notifier.notifyWaiting(waiting()), false, "a failed attempt still spent its slot");
  assert.deepEqual(calls, [0]);
});

test("the episode ledger is bounded so a long-lived parent cannot grow it forever", () => {
  const { notify } = recorder();
  const notifier = new BlockedWaitNotifier(notify, { now: fakeClock().now, limit: 1 });
  // Episodes start in the past, exactly as the manager reports them: the first
  // notice of any episode is due the moment it is raised.
  for (let i = 0; i < 300; i += 1) {
    notifier.notifyWaiting(waiting({ taskId: `episode-${i}`, blockedSince: SINCE - i }));
  }
  // The newest episode must still be tracked (i.e. the map was trimmed, not cleared).
  assert.equal(notifier.sentCount("episode-299", SINCE - 299), 1);
  assert.equal(notifier.sentCount("episode-0", SINCE), 0, "the oldest episodes are the ones dropped");
});

// ───────────────────────────────────────────── the ⏸ tab mark (parent side) ──

test("the waiting mark never pushes sigma's own leading σ out of position 1", () => {
  const label = "\u03c3 fixer·8ee7";
  const marked = withWaitingMark(label);
  assert.equal(marked.slice(0, 1), "\u03c3", "sweepDeadChildTabs / releaseTranscriptOwner match on char 1");
  assert.equal(marked, "\u03c3\u23f8 fixer·8ee7");
  assert.equal(withWaitingMark(marked), marked, "idempotent: a re-announce does not stack marks");
  assert.equal(withoutWaitingMark(marked), label, "and it comes off exactly");
  assert.equal(withWaitingMark(""), "\u23f8");
});
