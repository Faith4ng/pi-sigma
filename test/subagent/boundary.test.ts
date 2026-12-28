/**
 * Boundary tests for the subagent module.
 *
 * These pin the edges the ordinary behavior suites do not: exact caps,
 * malformed timestamps/tokens, empty and ambiguous identifiers, degenerate
 * numeric budgets, and non-finite values. Every case asserts the module either
 * keeps a documented invariant or degrades to "unknown"/refused instead of
 * throwing, guessing, or silently dropping the bound.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { tempDir, test } from "../temp-dir.ts";

isolateAgentDir();

import {
  decodeHtml,
  MAX_TEXT_LINE_CHARS,
  toReadableText,
} from "../../runtime/modules/subagent/child/readable-text.ts";
import { findTaskById } from "../../runtime/modules/subagent/live-policy.ts";
import {
  attemptDurationSeconds,
  blockedForSeconds,
  isBlocked,
  TaskManager,
} from "../../runtime/modules/subagent/task-manager.ts";
import {
  formatElapsed,
  parseTranscriptLines,
  splitModelReference,
} from "../../runtime/modules/subagent/live-viewer.ts";
import {
  DEFAULT_GENERATION_REFRESH_MS,
  DEFAULT_GENERATION_TOKEN_TTL_MS,
  formatGenerationToken,
  generationRefreshMs,
  generationTokenToolTicks,
  generationTokenTtlMs,
  toolInFlightEnabled,
  toolInFlightMaxMs,
} from "../../runtime/modules/subagent/child/generation-bridge.ts";
import {
  blockedNoticeSchedule,
  WAITING_MARK,
  withWaitingMark,
  withoutWaitingMark,
} from "../../runtime/modules/subagent/blocked-policy.ts";
import {
  makeChildPrompt,
  makeChildSessionName,
  makeSystemSnapshot,
} from "../../runtime/modules/subagent/child-prompt.ts";
import {
  childClaimTtlMs,
  createDoneWindow,
  doneVerdict,
  generationEvidence,
  paneLivenessEvidence,
  paneLivenessSignature,
} from "../../runtime/modules/subagent/pane-runner.ts";
import {
  capOutput,
  isWorkspaceScript,
  validateExecRequest,
} from "../../runtime/modules/subagent/child/exec-policy.ts";
import type { PersistedState, TaskRecord } from "../../runtime/modules/subagent/types.ts";

// ─────────────────────────────────────────────────────────── readable text ──

test("numeric character references outside Unicode stay literal instead of throwing", () => {
  const max = decodeHtml("&#1114111;");
  assert.equal(max, "\u{10ffff}", "the highest valid code point still decodes");
  assert.equal(decodeHtml("&#1114112;"), "&#1114112;", "one past the maximum is not a code point");
  assert.equal(decodeHtml("x &#999999999; y"), "x &#999999999; y");
  assert.equal(decodeHtml(`&#${"9".repeat(400)};`), `&#${"9".repeat(400)};`, "overflowing digits do not throw");
  assert.equal(decodeHtml("&#-1;"), "&#-1;", "negative references were never matched");
  assert.equal(toReadableText("<p>ok &#999999999; tail</p>"), "ok &#999999999; tail");
});

test("readable text line wrapping hits the exact character budget", () => {
  const exact = "x".repeat(MAX_TEXT_LINE_CHARS);
  assert.deepEqual(toReadableText(exact).split("\n"), [exact], "exactly at the cap is not wrapped");

  const over = "x".repeat(MAX_TEXT_LINE_CHARS + 1);
  assert.deepEqual(toReadableText(over).split("\n"), ["x".repeat(MAX_TEXT_LINE_CHARS), "x"]);

  // A space exactly at half the budget is a legal break; one character earlier
  // is too far back and forces a hard wrap instead.
  const half = `${"a".repeat(MAX_TEXT_LINE_CHARS / 2)} ${"b".repeat(100)}`;
  assert.deepEqual(toReadableText(half).split("\n"), ["a".repeat(80), "b".repeat(100)]);
  const beforeHalf = `${"a".repeat(79)} ${"b".repeat(200)}`;
  const wrapped = toReadableText(beforeHalf).split("\n");
  assert.equal(wrapped[0]!.length, MAX_TEXT_LINE_CHARS);
  assert.equal(wrapped.join(""), beforeHalf, "hard wrapping loses no characters");
});

// ─────────────────────────────────────────────────────── task ids and time ──

const task = (taskId: string, over: Partial<TaskRecord> = {}): TaskRecord =>
  ({ taskId, attempts: [], ...over } as TaskRecord);

test("ambiguous task-id prefixes are refused instead of guessing the first match", () => {
  const first = task("abcd-1111");
  const second = task("abcd-2222");
  assert.equal(findTaskById([first, second], ""), undefined);
  assert.equal(findTaskById([first, second], "   "), undefined);
  assert.equal(findTaskById([first, second], "abcd"), undefined, "two task ids share the prefix");
  assert.equal(findTaskById([first, second], "abc"), undefined);
  assert.equal(findTaskById([first, second], "abcd-1")?.taskId, first.taskId);
  assert.equal(findTaskById([first, second], "  abcd-2222  ")?.taskId, second.taskId);

  // An exact id always wins, even when another task has it as a prefix.
  const exact = task("abcd");
  assert.equal(findTaskById([exact, first], "abcd")?.taskId, exact.taskId);
});

test("attemptDurationSeconds refuses unparseable timestamps and clamps reversed intervals", () => {
  assert.equal(attemptDurationSeconds({ startedAt: "not-a-date", attempts: [] } as never), undefined);
  assert.equal(attemptDurationSeconds({ startedAt: undefined, attempts: [] } as never), undefined);
  assert.equal(
    attemptDurationSeconds({ startedAt: "2026-01-01T00:00:00Z", attempts: [{ startedAt: "not-a-date" }] } as never, 10_000),
    undefined,
    "an invalid latest-attempt start must not produce NaN",
  );
  assert.equal(
    attemptDurationSeconds({ startedAt: "2026-01-01T00:00:00Z", finishedAt: "not-a-date", attempts: [] } as never),
    undefined,
  );
  assert.equal(
    attemptDurationSeconds({ startedAt: "2026-01-01T00:00:10Z", finishedAt: "2026-01-01T00:00:00Z", attempts: [] } as never),
    0,
    "a clock that runs backwards never yields a negative duration",
  );
  assert.equal(
    attemptDurationSeconds({
      startedAt: "2026-01-01T00:00:00Z",
      attempts: [{ startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01.500Z" }],
    } as never),
    2,
    "fractional seconds round at the boundary",
  );
});

test("the blocked marker rejects non-finite timestamps and never reports NaN seconds", () => {
  for (const blockedSince of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, "123"]) {
    const view = { status: "running", blockedSince } as never;
    assert.equal(isBlocked(view), false, String(blockedSince));
    assert.equal(blockedForSeconds(view, 1_000), undefined, String(blockedSince));
  }
  assert.equal(isBlocked({ status: "completed", blockedSince: 1_000 }), false);
  const live = { status: "running", blockedSince: 1_000 } as never;
  assert.equal(isBlocked(live), true);
  assert.equal(blockedForSeconds(live, 500), 0, "future start clamps to zero");
  assert.equal(blockedForSeconds(live, 3_500), 3, "rounds at the half second");
});

class BoundaryStore {
  readonly dir = "";
  readonly legacyDir = "";
  private readonly seeds: TaskRecord[];
  constructor(seeds: TaskRecord[]) {
    this.seeds = seeds;
  }
  load(): PersistedState {
    return { version: 1, tasks: Object.fromEntries(this.seeds.map((item) => [item.taskId, structuredClone(item)])) };
  }
  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = this.seeds.map((item) => structuredClone(item));
    return parentSessionPath ? tasks.filter((item) => item.parentSessionPath === parentSessionPath) : tasks;
  }
  upsert(task: TaskRecord): void {
    const index = this.seeds.findIndex((item) => item.taskId === task.taskId);
    if (index >= 0) this.seeds[index] = structuredClone(task);
    else this.seeds.push(structuredClone(task));
  }
  remove(taskId: string): void {
    const index = this.seeds.findIndex((item) => item.taskId === taskId);
    if (index >= 0) this.seeds.splice(index, 1);
  }
}

test("TaskManager.resolveTask refuses empty and ambiguous prefixes, and exact ids win", () => {
  const root = tempDir("pi-sigma-boundary-manager-");
  const parentSessionPath = `${root}/parent.jsonl`;
  const now = "2026-01-01T00:00:00.000Z";
  const seed = (taskId: string): TaskRecord => ({
    taskId,
    parentSessionPath,
    parentCwd: root,
    role: "explorer",
    taskTitle: "boundary",
    prompt: "boundary",
    status: "completed",
    createdAt: now,
    finishedAt: now,
    updatedAt: now,
    attemptNumber: 0,
    attempts: [],
    timeoutSeconds: 60,
    authorizedPaths: [],
    followUps: [],
    reviveCount: 0,
    reviveHistory: [],
    reconciled: true,
  });
  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: root,
    sessionDir: root,
    store: new BoundaryStore([seed("abcd"), seed("abcd-1111"), seed("abcd-2222")]) as never,
    runChild: async () => { throw new Error("no child should run in this boundary test"); },
  });
  assert.equal(manager.resolveTask(""), undefined);
  assert.equal(manager.resolveTask("   "), undefined);
  assert.equal(manager.resolveTask("abcd")?.taskId, "abcd", "an exact match wins over longer ids");
  assert.equal(manager.resolveTask("  abcd-1111  ")?.taskId, "abcd-1111");
  assert.throws(() => manager.resolveTask("abcd-"), /ambiguous/i);
  assert.equal(manager.resolveTask("zzz"), undefined);
  manager.disposeWatch();
});

// ─────────────────────────────────────────────────────────────── live view ──

test("model-reference splitting and elapsed formatting handle degenerate inputs", () => {
  assert.deepEqual(splitModelReference(undefined), { provider: "unknown", model: "unknown" });
  assert.deepEqual(splitModelReference("   "), { provider: "unknown", model: "unknown" });
  assert.deepEqual(splitModelReference("  provider/model-name  "), { provider: "provider", model: "model-name" });
  assert.deepEqual(splitModelReference("provider/"), { provider: "provider", model: "unknown" });
  assert.deepEqual(splitModelReference("provider/model/with/slash"), { provider: "provider", model: "model/with/slash" });
  assert.deepEqual(splitModelReference("bare-model"), { provider: "unknown", model: "bare-model" });

  assert.equal(formatElapsed(undefined), "queued");
  assert.equal(formatElapsed("not-a-date"), "unknown");
  assert.equal(formatElapsed("2026-01-01T00:00:00Z", "not-a-date", 0), "unknown");
  assert.equal(formatElapsed("2026-01-01T00:00:10Z", "2026-01-01T00:00:00Z", 0), "00m 00s");
  assert.equal(formatElapsed("2026-01-01T00:00:00Z", undefined, Date.parse("2026-01-01T00:59:59.999Z")), "59m 59s");
  assert.equal(formatElapsed("2026-01-01T00:00:00Z", undefined, Date.parse("2026-01-01T01:00:00Z")), "1h 00m 00s");
});

test("transcript parsing keeps the minimum message budget and ignores malformed lines", () => {
  const message = (text: string) => JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  assert.deepEqual(parseTranscriptLines(""), []);
  assert.deepEqual(parseTranscriptLines("not json\nnull\n[]\n42\n\"x\"\n" + message("kept")), ["child kept"]);
  assert.deepEqual(parseTranscriptLines(`${message("one")}\n${message("two")}`, 1), ["child two"]);
  assert.deepEqual(
    parseTranscriptLines(`${message("one")}\n${message("two")}`, 0),
    ["child two"],
    "maxMessages below one still returns the newest message",
  );
  assert.deepEqual(parseTranscriptLines(`${message("one")}\n{bad\n`, 5), ["child one"], "a partial trailing line is skipped");
});

// ───────────────────────────────────────────────────────── generation token ──

test("generation token parsing rejects every malformed tool segment", () => {
  assert.equal(generationTokenToolTicks("0:2:t0"), 0);
  assert.equal(generationTokenToolTicks("0:2:t12"), 12);
  for (const token of [
    "", "0:2", "0:2:", "0:2:t", "0:2:t-1", "0:2:t1.5", "0:2:t1:2",
    "0:2:x1", "0:2:t 1", "t1", null, undefined, 123, {}, [],
  ]) {
    assert.equal(generationTokenToolTicks(token), undefined, String(token));
  }
  assert.equal(formatGenerationToken(0, 0), "0:0");
  assert.equal(formatGenerationToken(0, 0, 0), "0:0:t0");
});

test("generation env knobs reject non-finite and whitespace-only values", () => {
  assert.equal(generationRefreshMs({ PI_SIGMA_GENERATION_REFRESH_MS: " 123.9 " }), 123);
  for (const junk of ["", "   ", "Infinity", "-Infinity", "NaN", "0", "-0.5"]) {
    assert.equal(generationRefreshMs({ PI_SIGMA_GENERATION_REFRESH_MS: junk }), DEFAULT_GENERATION_REFRESH_MS, junk);
  }
  assert.equal(generationTokenTtlMs({ PI_SIGMA_GENERATION_REFRESH_MS: "20000" }), 80_000);
  assert.equal(generationTokenTtlMs({ PI_SIGMA_GENERATION_REFRESH_MS: "1" }), DEFAULT_GENERATION_TOKEN_TTL_MS);
  assert.equal(toolInFlightMaxMs({ PI_SIGMA_TOOL_INFLIGHT_MAX_MS: "0" }), 900_000);
  assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: " 0 " }), false);
  assert.equal(toolInFlightEnabled({ PI_SIGMA_TOOL_INFLIGHT: "false" }), true, "only the exact 0 switch is off");
});

// ────────────────────────────────────────────────────────── blocking policy ──

test("notice scheduling normalizes spent counts and stops at the exact limit", () => {
  const input = { blockedSince: 1_000, repeatMs: 100, limit: 3 };
  assert.deepEqual(blockedNoticeSchedule({ ...input, now: 999, sentCount: 0 }), { fire: false, count: 0, nextAt: 1_000 });
  assert.deepEqual(blockedNoticeSchedule({ ...input, now: 1_000, sentCount: 0 }), { fire: true, count: 0, nextAt: 1_000 });
  assert.deepEqual(
    blockedNoticeSchedule({ ...input, now: 1_000, sentCount: -5 }),
    { fire: true, count: 0, nextAt: 1_000 },
    "negative spent counts normalize to zero",
  );
  assert.deepEqual(
    blockedNoticeSchedule({ ...input, now: 1_000, sentCount: 1.9 }),
    { fire: false, count: 1, nextAt: 1_100 },
    "fractional spent counts floor",
  );
  assert.deepEqual(
    blockedNoticeSchedule({ ...input, now: 1_000, sentCount: Number.NaN }),
    { fire: true, count: 0, nextAt: 1_000 },
  );
  assert.deepEqual(
    blockedNoticeSchedule({ ...input, now: 99_999, sentCount: 3 }),
    { fire: false, count: 3, nextAt: Number.POSITIVE_INFINITY },
    "a spent budget never schedules another poll",
  );
  assert.deepEqual(
    blockedNoticeSchedule({ blockedSince: 1_000, now: 99_999, sentCount: 0, limit: 0, repeatMs: 100 }),
    { fire: false, count: 0, nextAt: Number.POSITIVE_INFINITY },
    "limit 0 silences the episode without ever firing",
  );
  assert.deepEqual(
    blockedNoticeSchedule({ ...input, now: 5_000, sentCount: 1_000 }),
    { fire: false, count: 1_000, nextAt: Number.POSITIVE_INFINITY },
  );
});

test("waiting-mark helpers handle empty, unmarked and already-marked labels", () => {
  assert.equal(withWaitingMark(""), WAITING_MARK);
  assert.equal(withWaitingMark(WAITING_MARK), WAITING_MARK);
  assert.equal(withoutWaitingMark(WAITING_MARK), "");
  const plain = "fixer·abcd";
  assert.equal(withoutWaitingMark(plain), plain);
  assert.equal(withoutWaitingMark("σ fixer·abcd"), "σ fixer·abcd");
  const label = "σ fixer·abcd";
  const marked = withWaitingMark(label);
  assert.equal(marked, `σ${WAITING_MARK} fixer·abcd`);
  assert.equal(withoutWaitingMark(marked), label);
});

// ───────────────────────────────────────────────────────────── child prompt ──

test("child session names keep the exact 80-character boundary and bound longer titles", () => {
  const exactTitle = "x".repeat(70); // "explorer: " (10) + 70 = 80
  assert.equal(makeChildSessionName("explorer", exactTitle, "12345678-abcd"), `explorer: ${exactTitle}`);

  const longTitle = "y".repeat(200);
  const bounded = makeChildSessionName("explorer", longTitle, "12345678-abcd");
  assert.ok(bounded.length <= 80);
  assert.ok(bounded.startsWith("explorer: "));
  assert.ok(bounded.endsWith(" 12345678"));

  assert.equal(makeChildSessionName("explorer", "  \n\t ", "abcdefgh"), "explorer: task");
  assert.equal(makeChildSessionName("fixer", "a   b\tc", "abcdefgh"), "fixer: a b c");
});

test("retry handoff truncates only reports past the 2000-character boundary", () => {
  const promptFor = (report: string) => makeChildPrompt("explorer", "Inspect only", [], [], undefined, undefined, {
    attemptId: "previous-attempt",
    report,
  });
  const exact = "r".repeat(2_000);
  const exactPrompt = promptFor(exact);
  assert.ok(exactPrompt.includes(`${exact}\n[End retry handoff]`), "a 2000-character report is kept intact");

  const over = "s".repeat(2_001);
  const overPrompt = promptFor(over);
  assert.ok(overPrompt.includes(`${"s".repeat(1_997)}...\n[End retry handoff]`));
  assert.equal(overPrompt.includes(over), false);
  assert.equal(overPrompt.includes("s".repeat(1_998)), false);
});

test("system snapshots measure UTF-8 bytes and copy their provenance list", () => {
  const content = "é中🙂";
  const sources = ["custom:a"];
  const snapshot = makeSystemSnapshot(content, sources);
  assert.equal(snapshot.length, 9, "UTF-8 bytes, not UTF-16 code units");
  assert.equal(snapshot.length, Buffer.byteLength(content, "utf8"));
  assert.equal(snapshot.sha256, createHash("sha256").update(content, "utf8").digest("hex"));
  assert.deepEqual(snapshot.sources, ["custom:a"]);
  sources.push("mutated");
  assert.deepEqual(snapshot.sources, ["custom:a"], "the snapshot owns its source list");
  assert.equal(makeSystemSnapshot("").length, 0);
});

// ────────────────────────────────────────────────────────────── pane runner ──

test("generation evidence and liveness samples stay conservative at their edges", () => {
  assert.deepEqual(generationEvidence("legacy", "0:0:t1"), { value: "0:0:t1", evidence: true, kind: "delta" });
  assert.deepEqual(generationEvidence("0:0:t1", "0:0:t2"), { value: "0:0:t2", evidence: true, kind: "tool" });
  assert.deepEqual(generationEvidence("0:0:t1", "  "), { value: "0:0:t1", evidence: false, kind: "delta" });

  assert.equal(paneLivenessSignature("no counters"), undefined);
  assert.equal(paneLivenessSignature("↑153.5k ↓4.5M"), "↑153.5k↓4.5M");
  assert.equal(paneLivenessSignature("↑oops ↓43k"), "↓43k", "an arrow without digits is ignored");
  assert.equal(paneLivenessSignature("first ↑1k\nchild says ↑9k"), "↑9k", "the last footer match wins");
  assert.deepEqual(paneLivenessEvidence(undefined, undefined), { signature: undefined, evidence: false });
  const signature = paneLivenessSignature("↑153k ↓43k");
  assert.deepEqual(paneLivenessEvidence(signature, undefined), { signature, evidence: false });
});

test("done grace expires exactly at the boundary and tolerates a backwards clock", () => {
  let now = 1_000;
  const window = createDoneWindow(30_000, () => now);
  assert.deepEqual(doneVerdict(window, true), { kind: "grace", elapsedMs: 0, remainingMs: 30_000 });
  now = 500;
  assert.deepEqual(doneVerdict(window, true), { kind: "grace", elapsedMs: 0, remainingMs: 30_000 });
  now = 30_999;
  assert.deepEqual(doneVerdict(window, true), { kind: "grace", elapsedMs: 29_999, remainingMs: 1 });
  now = 31_000;
  assert.deepEqual(doneVerdict(window, true), { kind: "missing_report", elapsedMs: 30_000, reason: "grace_expired" });
  assert.deepEqual(doneVerdict(createDoneWindow(30_000, () => 500), false), {
    kind: "missing_report", elapsedMs: 0, reason: "pane_dead",
  });
});

test("claim TTL treats every non-positive or non-finite budget as the minimum positive wall", () => {
  const ttl = 5_000;
  const minimum = childClaimTtlMs(1, ttl);
  for (const junk of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(childClaimTtlMs(junk, ttl), minimum, String(junk));
  }
  assert.equal(childClaimTtlMs(24 * 3600, ttl), 24 * 3600 * 1_000 + ttl + 10 * 60_000);
});

// ───────────────────────────────────────────────────────────── exec policy ──

test("capOutput keeps its bound at zero, negative, fractional and exact limits", () => {
  assert.deepEqual(capOutput("abcd", 4), { text: "abcd", truncated: false });
  assert.deepEqual(capOutput("abcde", 4), { text: "ab\n\n[... 1 chars elided ...]\n\nde", truncated: true });
  assert.deepEqual(capOutput("secret body", 0), {
    text: "\n\n[... 11 chars elided ...]\n\n",
    truncated: true,
  });
  assert.equal(capOutput("secret body", 0).text.includes("secret"), false, "a zero cap reveals nothing");
  assert.equal(capOutput("abc", -5).text.includes("abc"), false);
  assert.deepEqual(capOutput("abcdefghij", 5.9), {
    text: "abc\n\n[... 5 chars elided ...]\n\nij",
    truncated: true,
  });
});

test("workspace script checks respect path-segment boundaries", () => {
  const cwd = "/tmp/workspace";
  assert.equal(isWorkspaceScript(`${cwd}/x.ts`, cwd), true);
  assert.equal(isWorkspaceScript(`${cwd}/../workspace/a.ts`, cwd), true);
  assert.equal(isWorkspaceScript("/tmp/workspace2/x.ts", cwd), false, "a sibling prefix is outside the workspace");
  assert.equal(isWorkspaceScript("/tmp/workspace/../workspace-evil/a.ts", cwd), false);
});

test("exec arguments enforce the exact count, type and NUL boundaries", () => {
  const ctx = { cwd: "/tmp/workspace" };
  assert.equal(validateExecRequest(["pkg-config", ...Array(31).fill("x")], ctx).ok, true, "32 args are allowed");
  assert.match(
    validateExecRequest(["pkg-config", ...Array(32).fill("x")], ctx).reason ?? "",
    /too many arguments \(max 32\)/,
    "33 args are refused",
  );
  assert.match(validateExecRequest([123 as unknown as string, "x"], ctx).reason ?? "", /every argument must be a string/);
  assert.match(validateExecRequest(["node", "a.ts", "bad\0arg"], ctx).reason ?? "", /nul byte/);
  assert.match(validateExecRequest("node a.ts" as unknown as string[], ctx).reason ?? "", /non-empty argv/);
  assert.match(validateExecRequest([], ctx).reason ?? "", /non-empty argv/);
});
