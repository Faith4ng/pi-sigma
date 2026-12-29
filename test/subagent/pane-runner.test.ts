/**
 * Transcript-settling rules for the pane runner.
 *
 * These encode the two measured hazards: a steered message that has not been
 * answered yet, and an assistant message that merely ends on a tool call.
 */
import assert from "node:assert/strict";
import type { ChildRunOptions } from "../../runtime/modules/subagent/types.ts";
import { failingHerdrCli, stubHerdrCli } from "../herdr-fixture.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { buildBlockedLabel, decodeBlockedSignal } from "../../runtime/modules/subagent/blocked-policy.ts";
import { Herdr } from "../../runtime/sigma/herdr.ts";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import {
  buildPaneChildArgs,
  childBrief,
  childClaimTtlMs,
  childExtensions,
  childEnv,
  CHILD_TAB_SWEEP_THROTTLE_MS,
  closeRetainedChildTabsForSessionShutdown,
  focusChildTab,
  generationEvidence,
  GENERATION_PHASE,
  pendingToolCallEntry,
  TOOL_PHASE,
  transcriptToolInFlightMs,
  initializeChildTabReaping,
  finishedPaneTtl,
  herdrStateCandidates,
  herdrStateIntegration,
  lastSettledReport,
  paneLivenessAfterMs,
  paneLivenessEvidence,
  paneLivenessSignature,
  PANE_LIVENESS_PHASE,
  paneRunTarget,
  releaseTranscriptOwner,
  requestDeadChildTabSweep,
  sweepDeadChildTabs,
  __test__,
} from "../../runtime/modules/subagent/pane-runner.ts";
import { claimTab, readTabClaim, releaseTabClaim, tabClaimsDir } from "../../runtime/sigma/tab-claims.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";

// The grace window and the librarian egress policy resolve through the
// settings layer, so the developer's real pi-sigma.json must not decide these
// suites. Point the agent dir at a throwaway directory for the whole process.
isolateAgentDir();

const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (...blocks: any[]) => ({ type: "message", message: { role: "assistant", content: blocks } });
const text = (value: string) => ({ type: "text", text: value });
const toolCall = (name = "read") => ({ type: "toolCall", name, arguments: {} });
const toolResult = (name = "read") => ({ type: "message", message: { role: "toolResult", toolName: name, content: [] } });
const meta = () => ({ type: "model_change" });

for (const stopReason of ["aborted", "error"]) {
  test(`a real nonempty ${stopReason} assistant body is partial, never a settled report`, () => {
    assert.equal(lastSettledReport([user("task"), { type: "message", message: {
      role: "assistant", stopReason, content: [text("already streamed but unfinished")],
    } }]), null);
  });
}

async function withHermeticHerdr<T>(fn: () => T): Promise<T> {
  const socketPath = join(tempDir("pi-sigma-herdr-context-"), "herdr.sock");
  const previous = new Map(
    ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_WORKSPACE_ID"].map((name) => [name, process.env[name]]),
  );
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = socketPath;
  delete process.env.HERDR_WORKSPACE_ID;
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("pane footer liveness keeps only token counters", () => {
  const first = "⠋ 45s  ↑153k ↓43k R4.5M CH99.6% 12.5%/1.0M (auto) model-name";
  const sameCounters = "⠹ 91s  ↑153k   ↓43k R5.2M CH99.8% 15.0%/1.0M (auto) another-model";
  const movedCounters = "⠸ 92s  ↑153k ↓47k R5.2M CH99.8% 15.0%/1.0M (auto) another-model";

  assert.equal(paneLivenessSignature(first), "↑153k↓43k", "a real-shaped footer is recognized");
  assert.equal(paneLivenessSignature("⠋ 45s model-name (auto)"), undefined, "no counter footer is no evidence");
  assert.equal(
    paneLivenessSignature(first),
    paneLivenessSignature(sameCounters),
    "clock, spinner, spacing, and suffix changes cannot fake liveness",
  );
  assert.notEqual(paneLivenessSignature(first), paneLivenessSignature(movedCounters), "counter motion is activity");
});

test("pane footer liveness survives every footer shape pi can render", () => {
  // footer.js pushes each counter separately and drops zero-valued ones, so no
  // adjacency may be assumed. Measured 2026-09-13: an `↑…↓` pair-only regex saw
  // zero signatures on a real child and the rescue died silently.
  const cases: Array<[string, string | undefined, string]> = [
    // built-in stats line, input first
    ["↑153k ↓43k R4.5M CH99.6% 12.5%/1.0M (auto)", "↑153k↓43k", "built-in pair"],
    // zero input tokens: pi omits `↑` entirely
    ["↓43k R4.5M CH99.6% (auto)", "↓43k", "output only"],
    // an extended status line with the cache block between the arrows
    ["↑ 4.8M (U 642k + R 4.1M) | ↓ 57k | c 97.4% | $ $0.000", "↑4.8M↓57k", "text between arrows"],
    // a narrow pane wraps the footer across lines
    ["⠸ 92s ↑153k\n↓47k R5.2M", "↑153k↓47k", "wrapped footer"],
    // megabyte/whole-number units
    ["↑2 ↓1", "↑2↓1", "bare integers"],
  ];
  for (const [screen, expected, label] of cases) {
    assert.equal(paneLivenessSignature(screen), expected, label);
  }

  // The footer is the bottom-most line, so the last match of each arrow wins:
  // a child quoting an arrow pair in its own transcript text must not win.
  assert.equal(
    paneLivenessSignature("report says ↑9k ↓9k\n⠹ 30s ↑153k ↓43k R4.5M (auto)"),
    "↑153k↓43k",
    "transcript text above the footer cannot masquerade as the footer",
  );

  // Motion in either counter alone is activity; neither is required to move.
  const before = paneLivenessSignature("↑153k ↓43k");
  assert.equal(paneLivenessEvidence(before, paneLivenessSignature("↑153k ↓47k")).evidence, true, "output moved");
  assert.equal(paneLivenessEvidence(before, paneLivenessSignature("↑161k ↓43k")).evidence, true, "input moved (tool result landed)");
  assert.equal(paneLivenessEvidence(before, paneLivenessSignature("↑153k ↓43k R9M")).evidence, false, "a new R fragment is not activity");
});

test("pane footer liveness needs motion between two samples, not just a footer", () => {
  const first = paneLivenessSignature("⠋ 45s  ↑153k ↓43k (auto)");
  const moved = paneLivenessSignature("⠋ 47s  ↑153k ↓47k (auto)");

  // The first observation is a baseline: a wedged request still shows a counter
  // block, so "a footer exists" must never cure a stall.
  assert.deepEqual(paneLivenessEvidence(undefined, first), { signature: first, evidence: false });
  assert.equal(paneLivenessEvidence(first, first).evidence, false, "an unchanged footer is not activity");
  assert.equal(paneLivenessEvidence(first, moved).evidence, true, "counter motion is activity");
  assert.equal(paneLivenessEvidence(moved, moved).evidence, false);

  // A sample that matches nothing is "no evidence", and must not drop the
  // baseline either: otherwise the next read would fake a first-ever motion.
  const blank = paneLivenessEvidence(first, undefined);
  assert.deepEqual(blank, { signature: first, evidence: false });
  assert.equal(paneLivenessEvidence(blank.signature, moved).evidence, true, "a render gap cannot reset the baseline");
  assert.deepEqual(paneLivenessEvidence(undefined, undefined), { signature: undefined, evidence: false });
});

test("activity-only phase names are shared constants, not stringly-typed contracts", () => {
  // TaskManager recognises these exact phases and the probe attributes cures by
  // them: renaming either must be one edit.
  assert.equal(PANE_LIVENESS_PHASE, "child is producing output");
  assert.equal(GENERATION_PHASE, "child provider generation heartbeat");
  assert.equal(TOOL_PHASE, "child tool execution heartbeat");
  assert.notEqual(TOOL_PHASE, GENERATION_PHASE, "a tool tick must not be reported as provider output");
});

test("generation metadata requires motion between parent samples", () => {
  assert.deepEqual(generationEvidence(undefined, "0:42"), { value: "0:42", evidence: false, kind: "delta" });
  assert.deepEqual(generationEvidence("0:42", "0:42"), { value: "0:42", evidence: false, kind: "delta" });
  assert.deepEqual(generationEvidence("0:42", "0:43"), { value: "0:43", evidence: true, kind: "delta" });
  assert.deepEqual(generationEvidence("0:43", undefined), { value: "0:43", evidence: false, kind: "delta" });
  assert.deepEqual(generationEvidence("0:43", ""), { value: "0:43", evidence: false, kind: "delta" });
});

test("generation evidence says WHICH segment moved: a silent tool is not provider output", () => {
  // The shape of the false positive this fixes: count frozen at 0, only `t` moving.
  assert.deepEqual(generationEvidence("2:0:t7", "2:0:t8"), { value: "2:0:t8", evidence: true, kind: "tool" });
  assert.deepEqual(generationEvidence("2:0:t8", "2:0:t8"), { value: "2:0:t8", evidence: false, kind: "delta" });
  // A delta on its own stays attributed to the generation heartbeat.
  assert.deepEqual(generationEvidence("2:41:t0", "2:42:t0"), { value: "2:42:t0", evidence: true, kind: "delta" });
  // A turn boundary resets both counters; the delta is the stronger claim.
  assert.deepEqual(generationEvidence("2:41:t9", "3:0:t0"), { value: "3:0:t0", evidence: true, kind: "delta" });

  // Mixed-state formats, all of which must keep working:
  //  - parent new / child old (a `/reload` while a pre-fix child is running)
  //  - `PI_SIGMA_TOOL_INFLIGHT=0`, whose child publishes the old two-segment token
  assert.deepEqual(generationEvidence("2:41", "2:42"), { value: "2:42", evidence: true, kind: "delta" });
  assert.deepEqual(generationEvidence("2:0:t9", "3:0"), { value: "3:0", evidence: true, kind: "delta" });
  assert.deepEqual(generationEvidence("3:0", "3:0:t1"), { value: "3:0:t1", evidence: true, kind: "delta" });

  // Missing, blank, non-string and unchanged tokens preserve the baseline. None of
  // them may manufacture motion, whatever their segment count.
  for (const stale of [undefined, "", "   ", 42, {}, null]) {
    assert.deepEqual(generationEvidence("3:0:t1", stale), { value: "3:0:t1", evidence: false, kind: "delta" }, String(stale));
  }
  // An expired-but-unchanged tool token is not evidence either: this is the case
  // the ceiling relies on, where the wedged tool's token simply stops arriving.
  assert.deepEqual(generationEvidence("3:0:t1", "3:0:t1"), { value: "3:0:t1", evidence: false, kind: "delta" });
});

test("an unanswered tool call is one predicate, shared by the report reader and the supervisor", () => {
  const midWork = [user("go"), assistant(text("looking now"), toolCall())];
  assert.notEqual(pendingToolCallEntry(midWork), undefined, "the newest message is an assistant tool call");
  // The same shape `lastSettledReport` refuses to call a report.
  assert.equal(lastSettledReport(midWork), null);

  // Answered: the tool result is the newest message, so nothing is in flight.
  assert.equal(pendingToolCallEntry([...midWork, toolResult()]), undefined);
  // A settled report, and an unanswered steer, are both "no tool in flight".
  assert.equal(pendingToolCallEntry([user("go"), assistant(text("done"))]), undefined);
  assert.equal(pendingToolCallEntry([user("go"), assistant(text("a"), toolCall()), toolResult(), user("steer")]), undefined);
  // No transcript, and non-message records only.
  assert.equal(pendingToolCallEntry([]), undefined);
  assert.equal(pendingToolCallEntry([user("go"), meta()]), undefined);
  // A tool call inside a non-assistant message is not the child's work.
  assert.equal(pendingToolCallEntry([{ type: "message", message: { role: "user", content: [toolCall()] } }]), undefined);
  // A content field that is not an array must not throw out of a supervision tick.
  assert.equal(pendingToolCallEntry([{ type: "message", message: { role: "assistant", content: null } }]), undefined);
});

test("the unanswered tool call carries the timestamp its ceiling is measured from", () => {
  const root = tempDir("pi-sigma-tool-inflight-");
  const path = join(root, "child.jsonl");
  const startedAt = new Date(Date.now() - 5_000).toISOString();
  writeFileSync(
    path,
    [
      { type: "session", id: "s" },
      { type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: [text("go")] } },
      { type: "message", timestamp: startedAt, message: { role: "assistant", content: [text("working"), toolCall()] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
  assert.equal(transcriptToolInFlightMs(path), Date.parse(startedAt));

  // Answered -> no evidence at all.
  appendFileSync(path, `${JSON.stringify(toolResult())}\n`, "utf8");
  assert.equal(transcriptToolInFlightMs(path), undefined);

  // A missing/unreadable transcript is no evidence either: the fallback must fail
  // toward reporting the stall, never toward hiding it.
  assert.equal(transcriptToolInFlightMs(undefined), undefined);
  assert.equal(transcriptToolInFlightMs(join(root, "nope.jsonl")), undefined);
  rmSync(root, { recursive: true, force: true });
});

test("pane footer liveness delay defaults, disables at zero, and rejects junk", () => {
  assert.equal(paneLivenessAfterMs({}), 45_000);
  assert.equal(paneLivenessAfterMs({ PI_SIGMA_PANE_LIVENESS_AFTER_MS: "0" }), 0);
  assert.equal(paneLivenessAfterMs({ PI_SIGMA_PANE_LIVENESS_AFTER_MS: "1234.9" }), 1_234);
  for (const value of ["", "soon", "-1", "NaN", "Infinity"]) {
    assert.equal(paneLivenessAfterMs({ PI_SIGMA_PANE_LIVENESS_AFTER_MS: value }), 45_000, value);
  }
});

test("a final assistant text message is the report", () => {
  assert.equal(lastSettledReport([user("do it"), assistant(text("## Report\n\nall good"))]), "## Report\n\nall good");
});

test("non-message records after the answer do not hide it", () => {
  assert.equal(
    lastSettledReport([user("go"), assistant(text("done")), meta()]),
    "done",
  );
});

test("an unanswered steer blocks completion", () => {
  // Measured: pi absorbs a steer only at the next turn boundary, so returning
  // the pre-steer answer here would silently drop the correction.
  const entries = [user("count to 300"), assistant(text("1\n2\n300")), user("stop, reply STEER-ACK")];
  assert.equal(lastSettledReport(entries), null);
});

test("an assistant message ending on a tool call is mid-work", () => {
  assert.equal(lastSettledReport([user("go"), assistant(text("looking now"), toolCall())]), null);
});

test("a trailing tool result means the answer is not final", () => {
  assert.equal(lastSettledReport([user("go"), assistant(text("partial"), ), toolResult()]), null);
});

test("empty or assistant-less transcripts yield nothing", () => {
  assert.equal(lastSettledReport([]), null);
  assert.equal(lastSettledReport([user("go")]), null);
  assert.equal(lastSettledReport([assistant(text("   "))]), null);
});

test("multiple text blocks are joined", () => {
  assert.equal(lastSettledReport([assistant(text("part one"), text("part two"))]), "part one\n\npart two");
});

test("settled report extraction preserves raw text whitespace and only uses trim to reject an empty report", () => {
  const body = " \r\n\t42  \r\n\r\n";
  assert.equal(lastSettledReport([assistant(text(body))]), body);
  assert.equal(lastSettledReport([assistant(text("  "), text("42"), text("\n"))]), "  \n\n42\n\n\n");
  assert.equal(lastSettledReport([assistant(text("  \r\n\t"))]), null);
});

// The tab handle is never stored anywhere; `/live` reconstructs it from these
// two fields, so the label format is a contract, not a cosmetic choice.
test("a child tab is addressable from role + taskId alone", () => {
  const taskId = "8ee75e3f-bb97-4146-873c-317693ad6645";
  const target = paneRunTarget("explorer", taskId);
  assert.equal(target.label, "\u03c3 explorer\u00b78ee7");
  assert.ok(target.agentName.includes("explorer"));
  assert.ok(target.agentName.includes(taskId.slice(0, 8)));
});

// D17: the child must be handed the *same* thing the manager recorded. The
// resume instruction only exists inside the manager's envelope (`childPrompt`),
// so a runner that reads `prompt` re-runs the original task instead of
// continuing.
test("a child is delivered the manager's envelope, not the bare task", () => {
  const rawTask = "Remember the number 7";
  const envelope = [
    "[Pi Sigma revive \u2014 resuming your previous session]",
    `Original task: ${rawTask}`,
    "Continue with: which number did I ask you to remember?",
  ].join("\n");
  const brief = childBrief({ role: "explorer", prompt: rawTask, childPrompt: envelope } as never);
  assert.equal(brief, envelope);
  assert.notEqual(brief, rawTask);
});

test("a missing or blank envelope falls back to the raw task", () => {
  assert.equal(childBrief({ role: "explorer", prompt: "raw task" } as never), "raw task");
  assert.equal(childBrief({ role: "explorer", prompt: "raw task", childPrompt: "   " } as never), "raw task");
});

test("childEnv forwards generation bridge controls into the explicit pane environment", () => {
  const previous = {
    enabled: process.env.PI_SIGMA_GENERATION_BRIDGE,
    refresh: process.env.PI_SIGMA_GENERATION_REFRESH_MS,
  };
  try {
    process.env.PI_SIGMA_GENERATION_BRIDGE = "0";
    process.env.PI_SIGMA_GENERATION_REFRESH_MS = "9000";
    const env = childEnv({
      role: "explorer", taskId: "task", parentSessionPath: "parent", name: "child",
    } as ChildRunOptions);
    assert.equal(env.PI_SIGMA_GENERATION_BRIDGE, "0");
    assert.equal(env.PI_SIGMA_GENERATION_REFRESH_MS, "9000");
    // An unset switch is forwarded as "", which the child reads as its default —
    // never as an invented "0".
    assert.equal(env.PI_SIGMA_TOOL_INFLIGHT, "");
    assert.equal(env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS, "");
  } finally {
    if (previous.enabled === undefined) delete process.env.PI_SIGMA_GENERATION_BRIDGE;
    else process.env.PI_SIGMA_GENERATION_BRIDGE = previous.enabled;
    if (previous.refresh === undefined) delete process.env.PI_SIGMA_GENERATION_REFRESH_MS;
    else process.env.PI_SIGMA_GENERATION_REFRESH_MS = previous.refresh;
  }
});

test("childEnv explicitly forwards the tool-in-flight switches the child's heartbeat reads", () => {
  const previous = {
    inflight: process.env.PI_SIGMA_TOOL_INFLIGHT,
    max: process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS,
  };
  const options = { role: "explorer", taskId: "task", parentSessionPath: "parent", name: "child" } as ChildRunOptions;
  try {
    process.env.PI_SIGMA_TOOL_INFLIGHT = "0";
    process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = "45000";
    const env = childEnv(options);
    assert.equal(env.PI_SIGMA_TOOL_INFLIGHT, "0", "the off switch must survive into the child process");
    assert.equal(env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS, "45000");
    delete process.env.PI_SIGMA_TOOL_INFLIGHT;
    delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
    assert.equal(childEnv(options).PI_SIGMA_TOOL_INFLIGHT, "", "absent means the child's own default, i.e. on");
  } finally {
    if (previous.inflight === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT;
    else process.env.PI_SIGMA_TOOL_INFLIGHT = previous.inflight;
    if (previous.max === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
    else process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = previous.max;
  }
});

test("childEnv forwards the parent's egress trust mode, resolved from settings", () => {
  const options = {
    role: "librarian", taskId: "task", parentSessionPath: "parent", name: "child",
  } as ChildRunOptions;
  const settings = loadSettings().settings;
  settings.librarian.egressTrust = "proxy";
  saveSettings(settings);
  invalidateSettingsCache();
  assert.equal(childEnv(options).PI_SIGMA_EGRESS_TRUST, "proxy");
  settings.librarian.egressTrust = "";
  saveSettings(settings);
  invalidateSettingsCache();
  assert.equal(childEnv(options).PI_SIGMA_EGRESS_TRUST, "");
});

test("childEnv forwards only a grant path, only to a librarian whose profile allows web_search", () => {
  const options = (role: ChildRunOptions["role"]): ChildRunOptions => ({
    role, taskId: "task", parentSessionPath: "parent", name: "child", prompt: "Fixture task",
    cwd: "/tmp/fixture", sessionDir: "/tmp/fixture/sessions", sessionId: "fixture-session",
    timeoutSeconds: 60, signal: new AbortController().signal, webSearchGrantPath: "/tmp/fixture/grant.json",
  });
  const librarian = options("librarian");
  assert.equal(childEnv(librarian).PI_SIGMA_LIBRARIAN_SEARCH_GRANT, librarian.webSearchGrantPath);
  const readOnlyProfile = { tools: ["read"], instructions: "Fixture instructions", source: "builtin" as const };
  assert.equal(childEnv({ ...librarian, profile: readOnlyProfile }).PI_SIGMA_LIBRARIAN_SEARCH_GRANT, undefined);
  for (const role of ["librarian", "explorer", "fixer"] as const) {
    const env = childEnv(options(role));
    for (const key of ["EXA_API_KEY", "TAVILY_API_KEY", "PI_SIGMA_WEB_PROVIDER"]) {
      assert.equal(Object.hasOwn(env, key), false, `${role} must not receive ${key}`);
    }
    if (role !== "librarian") {
      assert.equal(Object.hasOwn(env, "PI_SIGMA_LIBRARIAN_SEARCH_GRANT"), false);
      assert.equal(Object.hasOwn(env, "PI_SIGMA_EGRESS_TRUST"), false);
    }
  }
});

test("a fresh child names a new session, a resumed child continues the file (D16/D17)", () => {
  // A typed fixture, not `as never`: the cast disabled checking for this whole
  // call site (and made the spreads below illegal), which is precisely how the
  // launch-argument tests could pass while asserting nothing.
  const base: ChildRunOptions = {
    role: "explorer",
    prompt: "do it",
    name: "explorer: do it",
    cwd: "/tmp/pi-sigma-unit",
    parentSessionPath: "/tmp/pi-sigma-unit/parent.jsonl",
    sessionId: "016c70c0-ce03-4adc-bbff-69756c5edec5",
    sessionDir: "/tmp/pi-sigma-unit-sessions",
    attemptId: "d977bc19-dc25-454b-bd63-d530f911448a",
    taskId: "7f3c9d2a-b1e4-4c86-9a20-5d6e7f8a9b0c",
    timeoutSeconds: 60,
    signal: new AbortController().signal,
  };
  const transcript = "/tmp/pi-sigma-unit-sessions/016c70c0.jsonl";
  const fresh = buildPaneChildArgs(base, "/tmp/pi-sigma-unit-agent", "/tmp/pi-sigma-unit-src");
  assert.ok(fresh.includes("--session-id"));
  assert.equal(fresh.includes("--session"), false);

  const resumed = buildPaneChildArgs({ ...base, resumeSessionPath: transcript }, "/tmp/pi-sigma-unit-agent", "/tmp/pi-sigma-unit-src");
  assert.equal(resumed.includes("--session-id"), false);
  assert.deepEqual(resumed.slice(resumed.indexOf("--session"), resumed.indexOf("--session") + 2), ["--session", transcript]);

  // D21: a *fresh* child is also launched by path, because the runner pre-wrote
  // the header (with parentSession) instead of letting session-lineage call
  // newSession() and silence herdr's state reporter.
  const preWritten = buildPaneChildArgs({ ...base, sessionLaunchPath: transcript }, "/tmp/a", "/tmp/s");
  assert.equal(preWritten.includes("--session-id"), false);
  assert.deepEqual(preWritten.slice(preWritten.indexOf("--session"), preWritten.indexOf("--session") + 2), ["--session", transcript]);
});

test("the pre-written child header is deterministic and carries the parent link", async () => {
  const { writeChildSessionHeader } = await import("../../runtime/modules/subagent/pane-runner.ts");
  const dir = tempDir("sigma-hdr-");
  const now = new Date("2026-09-02T21:52:32.926Z");
  const first = writeChildSessionHeader({
    sessionDir: dir,
    sessionId: "adb3cfa0-61cb-47bb-bfdc-e7fa7f353350",
    cwd: "/repo",
    parentSessionPath: "/tmp/parent.jsonl",
    now,
  });
  assert.equal(first.wrote, true);
  // pi's own naming convention: <iso-with-dashes>_<sessionId>.jsonl
  assert.equal(first.path, join(dir, "2026-09-02T21-52-32-926Z_adb3cfa0-61cb-47bb-bfdc-e7fa7f353350.jsonl"));
  const header = JSON.parse(readFileSync(first.path, "utf8").split("\n")[0]);
  assert.equal(header.type, "session");
  assert.equal(header.id, "adb3cfa0-61cb-47bb-bfdc-e7fa7f353350");
  assert.equal(header.parentSession, "/tmp/parent.jsonl");
  const again = writeChildSessionHeader({ sessionDir: dir, sessionId: "adb3cfa0-61cb-47bb-bfdc-e7fa7f353350", cwd: "/repo", parentSessionPath: "/tmp/parent.jsonl", now });
  assert.equal(again.wrote, false, "an existing transcript is never rewritten");
  assert.equal(readFileSync(again.path, "utf8"), readFileSync(first.path, "utf8"));
});

// D18: the status lamp comes from herdr's own pi integration, which sigma must
// re-add explicitly because every child starts with `--no-extensions`. The path
// is probed (PI_CODING_AGENT_DIR may point anywhere) and a missing file may only
// ever degrade to "stays idle", never to "child cannot start".
test("the herdr state reporter is probed across the plausible agent dirs", () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    const root = tempDir("sigma-state-probe-");
    const agentDir = join(root, "agent");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    const installed = join(agentDir, "extensions", "herdr-agent-state.ts");
    writeFileSync(installed, "export default function register() {}\n", "utf8");

    assert.ok(herdrStateCandidates(agentDir).includes(installed));
    assert.equal(herdrStateIntegration(agentDir), installed);

    // argv carries exactly one `-e` for it, and still refuses everything else.
    const args = buildPaneChildArgs(
      { role: "explorer", prompt: "t", sessionId: "s", sessionDir: root, name: "n" } as never,
      agentDir,
      join(import.meta.dirname, "../..", "runtime"),
    );
    assert.equal(args[0], "--no-extensions");
    assert.equal(args.filter((arg) => arg === installed).length, 1);
    assert.equal(args.filter((arg) => arg === "-e").length, args.filter((arg) => arg.endsWith(".ts")).length);

    // Not installed: no hole in the allowlist, no throw, child still starts.
    const missing = herdrStateIntegration(join(root, "nowhere-but-empty"));
    assert.ok(missing === undefined || existsSync(missing));
    const list = childExtensions("explorer", join(root, "nowhere-but-empty"), join(import.meta.dirname, "../..", "runtime"));
    assert.equal(list.some((path) => !path || !existsSync(path)), false);
    assert.ok(list.some((path) => path.endsWith("access-guard.ts")));
  } finally {
    if (saved !== undefined) process.env.PI_CODING_AGENT_DIR = saved;
  }
});

// Unknown ownership must not authorize a second writer.
test("releaseTranscriptOwner fails closed when ownership cannot be verified", async () => {
  const offline = { available: false } as never;
  await assert.rejects(() => releaseTranscriptOwner(offline, "/tmp/sigma-unit-transcript.jsonl"), /ownership/);
  const unreachable = {
    available: true,
    listAgentsAsync: () => {
      throw new Error("herdr is gone");
    },
  } as never;
  await assert.rejects(() => releaseTranscriptOwner(unreachable, "/tmp/sigma-unit-transcript.jsonl"), /ownership/);
  const online = { available: true } as never;
  assert.deepEqual(await releaseTranscriptOwner(online, ""), { closed: [] });
});

test("focusChildTab degrades to a reason, never a throw", async (t) => {
  await withHermeticHerdr(async () => {
    const missing = await focusChildTab({
      role: "fixer",
      attempts: [{ sessionId: "00000000-0000-0000-0000-000000000000" }],
    } as never);
    assert.equal(missing.ok, false);
    assert.ok(missing.reason);

    const unstarted = await focusChildTab({ role: "explorer", attempts: [] } as never);
    assert.equal(unstarted.ok, false);
    assert.match(unstarted.reason ?? "", /task id/);

    t.mock.method(Herdr.prototype, "findTabByLabelAsync", async () => { throw new Error("fixture backend unavailable"); });
    const unavailable = await focusChildTab({ role: "explorer", taskId: "fixture-task" } as never);
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.reason ?? "", /fixture backend unavailable/);
  });
});

// `/live` must not guess when there is more than one obvious child (live-policy.ts,
// not live-viewer.ts: the policy module must stay importable without pi-tui).
const task = (id: string, status: string) => ({ taskId: id, status }) as never;
test("/live jumps straight to the only child", async () => {
  const { resolveLiveJump } = await import("../../runtime/modules/subagent/live-policy.ts");
  const one = resolveLiveJump([task("a", "running")]);
  assert.equal(one.target?.taskId, "a");
  assert.equal(one.chooser, false);
});

test("/live asks which one when several are alive", async () => {
  const { resolveLiveJump } = await import("../../runtime/modules/subagent/live-policy.ts");
  const many = resolveLiveJump([task("a", "running"), task("b", "starting")]);
  assert.equal(many.target, undefined);
  assert.equal(many.chooser, true);
  assert.equal(many.alive.length, 2);
});

test("/live prefers the lone alive child over a finished one", async () => {
  const { resolveLiveJump } = await import("../../runtime/modules/subagent/live-policy.ts");
  const mixed = resolveLiveJump([task("done1", "completed"), task("live1", "running")]);
  assert.equal(mixed.target?.taskId, "live1");
});

test("/live with an explicit id always targets it, even among many", async () => {
  const { resolveLiveJump } = await import("../../runtime/modules/subagent/live-policy.ts");
  const picked = resolveLiveJump([task("a", "running"), task("b", "running")], "b");
  assert.equal(picked.target?.taskId, "b");
  assert.equal(picked.chooser, false);
});

test("/live on a finished board offers the picker, not a guess", async () => {
  const { resolveLiveJump } = await import("../../runtime/modules/subagent/live-policy.ts");
  const done = resolveLiveJump([task("a", "completed"), task("b", "failed")]);
  assert.equal(done.target, undefined);
  assert.equal(done.chooser, true);
});

// Tab identity unification: the label and agent name derive from the **task
// id** (the Job Board id), which is stable across revive and automatic-sibling
// attempts — one task, one tab identity, aligned with every report. The
// session id stays per-transcript and is no longer part of the tab identity
// (this replaces the old per-attempt rule of D16).
test("tab identity is per task: stable across attempts, distinct across tasks", async () => {
  const sid = "016c70c0-ce03-4adc-bbff-69756c5edec5";
  const taskOne = "d977bc19-dc25-454b-bd63-d530f911448a";
  const taskTwo = "9e01e26d-b7d6-4942-8d31-38cfe55308b8";
  const attemptOne = "44d0a8c6-1f2e-4a3b-8c5d-6e7f8a9b0c1d";
  const attemptTwo = "77b3e2f9-0a1b-4c8d-9e2f-3a4b5c6d7e8f";
  const a1 = paneRunTarget("explorer", taskOne);
  const a2 = paneRunTarget("explorer", taskOne);
  assert.equal(a1.agentName, a2.agentName, "same task keeps its agent name across attempts");
  assert.equal(a1.label, a2.label, "same task keeps its label across attempts");
  const b = paneRunTarget("explorer", taskTwo);
  assert.notEqual(a1.agentName, b.agentName);
  assert.notEqual(a1.label, b.label);
  // focusChildTab resolves by taskId, so it follows the task, not the attempt.
  await withHermeticHerdr(async () => {
    const focus = await focusChildTab({
      role: "explorer",
      taskId: taskOne,
      attempts: [{ attemptId: attemptOne, sessionId: sid }, { attemptId: attemptTwo, sessionId: sid }],
    } as never);
    assert.equal(focus.label, a1.label);
  });
});

// D20a: a sweep run by one process used to destroy another parent's *retained*
// child tabs. Ownership now has to be readable across processes, and a tab with
// no claim is unknown — never garbage.
function fakeHerdr(tabId: string) {
  const closed: string[] = [];
  const herdr: any = {
    available: true,
    owned: { claimTab() {}, releaseTab() {}, claimPane() {}, release() {}, ownsPane() { return false; } },
    context: { workspaceId: "wA" },
    snapshotAsync: () => ({ panes: [{ pane_id: "wA:pF", tab_id: tabId }] }),
    listTabsAsync: () => [{ tab_id: tabId, workspace_id: "wA", label: "\u03c3 explorer·f00d" }],
    // The global view the claim prune is allowed to trust (same tab here;
    // tests that need a wider world override this).
    listAllTabsAsync: () => [{ tab_id: tabId, workspace_id: "wA" }],
    // A dead child: the pane fell back to the shell, so the process test alone
    // would happily reclaim it.
    processInfoAsync: () => ({ pid: 4242, name: "bash" }),
    closeTabAsync: (id: string) => {
      closed.push(id);
    },
  };
  return { herdr, closed };
}

function writeForeignClaim(tabId: string, pid: number, expiresAt: string): void {
  const dir = tabClaimsDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${tabId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`),
    JSON.stringify({ pid, tabId, claimedAt: new Date().toISOString(), expiresAt }),
    "utf8",
  );
}

/**
 * Point the process-wide claim store into this test's temp root. Sweeps now
 * prune vanished claims, so an un-isolated test could touch (or be fooled by)
 * the real /tmp/pi-sigma/tab-claims of live parents on this machine.
 */
function isolateClaimStore(t: { after: (fn: () => void) => void }): string {
  const root = tempDir("sigma-claims-root-");
  const previous = process.env.PI_SIGMA_TMP_ROOT;
  process.env.PI_SIGMA_TMP_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SIGMA_TMP_ROOT;
    else process.env.PI_SIGMA_TMP_ROOT = previous;
  });
  return root;
}

test("a sweep leaves tabs that a live parent still retains", async (t) => {
  isolateClaimStore(t);
  const { herdr, closed } = fakeHerdr("wA:tLiveClaim");
  writeForeignClaim("wA:tLiveClaim", process.ppid, new Date(Date.now() + 600_000).toISOString());
  const result = await sweepDeadChildTabs(herdr);
  assert.deepEqual(closed, [], "no tab may be closed");
  assert.equal(result.closed.length, 0);
  assert.ok(result.kept.join(" ").includes(`retained by pid ${process.ppid}`));
});

test("an unclaimed sigma tab is left alone instead of guessed at", async (t) => {
  isolateClaimStore(t);
  const { herdr, closed } = fakeHerdr("wA:tNoClaim");
  const result = await sweepDeadChildTabs(herdr);
  assert.equal(closed.length, 0);
  assert.match(result.kept.join(" "), /unclaimed/);
});

test("a tab whose owner died is reclaimed", async (t) => {
  isolateClaimStore(t);
  const { herdr, closed } = fakeHerdr("wA:tCorpse");
  writeForeignClaim("wA:tCorpse", 999_999, new Date(Date.now() + 600_000).toISOString());
  const result = await sweepDeadChildTabs(herdr);
  assert.deepEqual(closed, ["wA:tCorpse"]);
  assert.equal(result.closed.length, 1);
});

// The sweep runs workspace-scoped (listTabs), but the claim prune must decide
// "vanished" from the GLOBAL view: wY:tAlive still exists in herdr even though
// the caller's workspace listing cannot see it — deleting its fence here is the
// exact D20a disaster the workspace-scoped set once caused.
test("a sweep never prunes a stale claim whose tab still exists in another workspace", async (t) => {
  isolateClaimStore(t);
  const foreignTab = "wY:tAliveElsewhere";
  const { herdr } = fakeHerdr("wX:tLocal");
  herdr.context = { workspaceId: "wX" };
  herdr.listTabsAsync = () => [{ tab_id: "wX:tLocal", workspace_id: "wX", label: "\u03c3 explorer·f00d" }];
  herdr.snapshotAsync = () => ({ panes: [{ pane_id: "wX:pF", tab_id: "wX:tLocal" }] });
  herdr.listAllTabsAsync = () => [
    { tab_id: "wX:tLocal", workspace_id: "wX" },
    { tab_id: foreignTab, workspace_id: "wY" },
  ];
  // stale owner (pid certainly dead) → prune-eligible IF the tab looks gone;
  // the global listing says it is not, so the claim must survive.
  writeForeignClaim(foreignTab, 999_999, new Date(Date.now() + 600_000).toISOString());
  await sweepDeadChildTabs(herdr);
  assert.notEqual(readTabClaim(foreignTab), undefined, "another workspace's live tab keeps its fence");
});

test("a stale claim for a tab gone from every workspace is pruned by the sweep", async (t) => {
  isolateClaimStore(t);
  const goneTab = "wX:tGoneEverywhere";
  // fakeHerdr's listAllTabs returns the one local tab: non-empty, so the
  // prune path is genuinely exercised here (an empty listing must skip prune,
  // pinned by the next test).
  const { herdr } = fakeHerdr("wX:tLocal");
  writeForeignClaim(goneTab, 999_999, new Date(Date.now() + 600_000).toISOString());
  await sweepDeadChildTabs(herdr);
  assert.equal(readTabClaim(goneTab), undefined, "the vanished-tab residue self-heals");
});

// Measured risk that kills the "empty = fact" reading: `tab list` can answer
// successfully with an EMPTY list while herdr restarts or has not finished
// adopting workspaces, and a live session never truly has zero tabs. Pruning
// on that blip would delete the close fence of tabs still on the user's screen
// — exactly the accident the D20a header records.
test("an empty global tab listing is unknown, not proven absence: the sweep prunes nothing", async (t) => {
  isolateClaimStore(t);
  const { herdr } = fakeHerdr("wX:tLocal");
  herdr.listAllTabsAsync = () => [];
  writeForeignClaim("wX:tStaleVictim", 999_999, new Date(Date.now() + 600_000).toISOString());
  writeForeignClaim("wX:tExpiredVictim", 1, new Date(Date.now() - 1).toISOString());
  await assert.doesNotReject(() => sweepDeadChildTabs(herdr), "an empty listing is a completed sweep, not an error");
  assert.notEqual(readTabClaim("wX:tStaleVictim"), undefined, "stale claims survive an empty-listing round");
  assert.notEqual(readTabClaim("wX:tExpiredVictim"), undefined, "expired claims survive an empty-listing round");
});

test("a sweep skips the claim prune when the global listing fails", async (t) => {
  isolateClaimStore(t);
  const goneTab = "wX:tPruneBlind";
  const { herdr } = fakeHerdr("wX:tLocal");
  herdr.listAllTabsAsync = () => {
    throw new Error("tab list refused");
  };
  writeForeignClaim(goneTab, 999_999, new Date(Date.now() + 600_000).toISOString());
  await assert.doesNotReject(() => sweepDeadChildTabs(herdr), "a failed global view must not fail the sweep");
  assert.notEqual(readTabClaim(goneTab), undefined, "unknown existence is never proven absence");
});

const runScheduledImmediately = (callback: () => void) => {
  callback();
  return { unref() {} } as never;
};

test("registration queues a child-tab sweep and an unavailable herdr is a safe no-op", async () => {
  __test__.resetChildTabReaping();
  assert.doesNotThrow(() => {
    assert.equal(requestDeadChildTabSweep({
      schedule: runScheduledImmediately,
      herdrFactory: () => ({ available: false }) as never,
    }), true);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(__test__.childTabsSwept(), true, "unavailable is a completed no-op, not a thrown sweep");
  const mainSource = readFileSync(join(import.meta.dirname, "../..", "runtime/modules/subagent", "extension.ts"), "utf8");
  assert.match(mainSource, /initializeChildTabReaping\(\);/);
  assert.match(mainSource, /closeRetainedChildTabsForSessionShutdown\(event\.reason\);/);
  __test__.resetChildTabReaping();
});

test("a thrown registration sweep leaves the first-spawn fallback armed", async (t) => {
  isolateClaimStore(t);
  __test__.resetChildTabReaping();
  let registrationAttempts = 0;
  requestDeadChildTabSweep({
    schedule: runScheduledImmediately,
    herdrFactory: () => ({
      available: true,
      snapshotAsync: () => {
        registrationAttempts += 1;
        throw new Error("socket unavailable");
      },
    }) as never,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registrationAttempts, 1);
  assert.equal(__test__.childTabsSwept(), false);

  let spawnSweeps = 0;
  __test__.sweepChildTabsBeforeSpawn({
    available: true,
    snapshotAsync: () => ({ panes: [] }),
    listTabsAsync: () => {
      spawnSweeps += 1;
      return [];
    },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(spawnSweeps, 1, "the first spawn retries after registration failed");
  assert.equal(__test__.childTabsSwept(), true);
  __test__.resetChildTabReaping();
});

test("opportunistic child-tab sweeps are throttled", async (t) => {
  isolateClaimStore(t);
  __test__.resetChildTabReaping();
  let sweeps = 0;
  let now = 1_000;
  const herdr = {
    available: true,
    snapshotAsync: () => ({ panes: [] }),
    listTabsAsync: () => {
      sweeps += 1;
      return [];
    },
  } as never;
  const options = {
    nowMs: () => now,
    throttleMs: CHILD_TAB_SWEEP_THROTTLE_MS,
    schedule: runScheduledImmediately,
    herdrFactory: () => herdr,
  };
  assert.equal(requestDeadChildTabSweep(options), true);
  assert.equal(requestDeadChildTabSweep(options), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sweeps, 1);
  now += CHILD_TAB_SWEEP_THROTTLE_MS;
  assert.equal(requestDeadChildTabSweep(options), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sweeps, 2);
  __test__.resetChildTabReaping();
});

test("session_shutdown quit closes retained tabs, while reload and running children are untouched", async () => {
  __test__.resetChildTabReaping();
  const quit: string[] = [];
  const closed: string[] = [];
  const herdr = {
    available: true,
    getAsync: () => ({ agent_status: "idle" }),
    quit: (target: string) => quit.push(target),
    closeTabAsync: (tabId: string) => closed.push(tabId),
  } as never;
  __test__.retainFinishedChildTab(herdr, "finished-agent", "wA:tFinished", finishedPaneTtl());
  // This represents a claimed/running child: it has not passed teardown and is
  // therefore deliberately absent from the retained-tab registry.
  const runningTab = "wA:tRunning";
  assert.equal(__test__.retainedChildTabCount(), 1);

  await closeRetainedChildTabsForSessionShutdown("reload");
  assert.deepEqual(closed, [], "reload preserves the retention window");
  assert.equal(__test__.retainedChildTabCount(), 1);

  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.deepEqual(quit, [], "shutdown close must not type /quit into an idle child");
  assert.deepEqual(closed, ["wA:tFinished"]);
  assert.equal(closed.includes(runningTab), false);
  assert.equal(__test__.retainedChildTabCount(), 0);
  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.deepEqual(closed, ["wA:tFinished"], "the shutdown drain is idempotent");

  const offlineCalls: string[] = [];
  __test__.retainFinishedChildTab({
    available: false,
    quit: () => offlineCalls.push("quit"),
    closeTabAsync: () => offlineCalls.push("close"),
  } as never, "offline-agent", "wA:tOffline", finishedPaneTtl());
  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.deepEqual(offlineCalls, [], "unavailable herdr is abandoned without blocking host shutdown");
});

test("cleanup failures reach the task progress channel without escaping", async () => {
  const runnerSource = readFileSync(join(import.meta.dirname, "../..", "runtime/modules/subagent", "pane-runner.ts"), "utf8");
  assert.match(runnerSource, /progress\("tab cleanup warning", message\)/, "production cleanup warning must reach TaskManager");
  __test__.resetChildTabReaping();
  const warnings: string[] = [];
  const broken = {
    available: true,
    getAsync: () => ({ agent_status: "idle" }),
    quit() {},
    closeTabAsync: () => {
      throw new Error("close RPC failed");
    },
  } as never;

  __test__.retainFinishedChildTab(broken, "finished-agent", "wA:tShutdownFail", finishedPaneTtl(), (message) => warnings.push(message));
  await assert.doesNotReject(() => closeRetainedChildTabsForSessionShutdown("quit"));
  assert.match(warnings[0] ?? "", /host quit.*close RPC failed/);

  const closed = await __test__.closeLater(broken, "finished-agent", "wA:tTtlFail", 0, (message) => warnings.push(message));
  assert.equal(closed, false);
  assert.match(warnings[1] ?? "", /retention TTL.*close RPC failed/);

  await assert.doesNotReject(() => __test__.closeLater(broken, "finished-agent", "wA:tWarningFail", 0, () => {
    throw new Error("progress persistence failed");
  }));
});

// The wJ:t25 incident: the user closed the tab, the TTL close got
// tab_not_found, closeLater reported a false cleanup failure and returned
// false — so the claim was never released. With the idempotent close in
// runtime/sigma/herdr.ts, the real Herdr now returns success and the claim goes.
test("TTL reclaim of a tab herdr already lost releases the claim and warns nobody", async (t) => {
  isolateClaimStore(t);
  failingHerdrCli(t, "tab_not_found", "tab wA:tGoneByUser not found");
  const herdr = new Herdr({ available: true });
  const tabId = "wA:tGoneByUser";
  herdr.owned.claimTab(tabId);
  claimTab(tabId, { ttlMs: 60_000 });
  const warnings: string[] = [];
  const result = await __test__.closeLater(herdr, "gone-agent", tabId, 0, (message) => warnings.push(message));
  assert.equal(result, true, "a vanished tab is the desired end state, not a failed cleanup");
  assert.deepEqual(warnings, [], "no cleanup warning may fire for a tab that is already gone");
  if (result) releaseTabClaim(tabId);
  assert.equal(readTabClaim(tabId), undefined, "the claim file must not leak");
  assert.equal(herdr.owned.ownsTab(tabId), false);
});

test("a missing agent releases its retained transcript only after the exact tab is confirmed gone", async (t) => {
  isolateClaimStore(t);
  __test__.resetChildTabReaping();
  t.after(() => __test__.resetChildTabReaping());
  const tabId = "wA:tManuallyClosed";
  const herdr = new Herdr({ available: true });
  herdr.owned.link("wA:pProbe", tabId);
  claimTab(tabId, { ttlMs: 60_000 });
  const warnings: string[] = [];
  let releases = 0;
  __test__.retainFinishedChildTab(herdr, "wA:pProbe", tabId, 60_000, message => warnings.push(message), {
    releaseWriter: () => releases++,
  });
  stubHerdrCli(t, `
    const args = process.argv.slice(2).join(" ");
    if (args === "tab get ${tabId}") {
      console.log(JSON.stringify({ result: { tab: { tab_id: "${tabId}" } } }));
    } else {
      console.error(JSON.stringify({ error: { code: "agent_not_found", message: args } }));
      process.exitCode = 1;
    }
  `);
  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.deepEqual(warnings, []);
  assert.equal(releases, 0, "a shell without a recognized agent may still own the session");
  assert.ok(readTabClaim(tabId));

  failingHerdrCli(t, "agent_not_found", "agent not found");
  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.equal(releases, 0, "ambiguous lookup errors are not proof the tab is gone");
  assert.ok(readTabClaim(tabId));

  failingHerdrCli(t, "tab_not_found", "tab not found");
  await closeRetainedChildTabsForSessionShutdown("quit");
  await closeRetainedChildTabsForSessionShutdown("quit");
  assert.equal(releases, 1);
  assert.equal(readTabClaim(tabId), undefined);
  assert.equal(herdr.owned.ownsTab(tabId), false);
  assert.equal(__test__.retainedChildTabCount(), 0);
});

test("initializing pi-sigma does not add a SIGTERM listener", () => {
  __test__.resetChildTabReaping();
  const before = process.listenerCount("SIGTERM");
  initializeChildTabReaping();
  assert.equal(process.listenerCount("SIGTERM"), before);
  // The registration wiring itself is pinned above; this executable check
  // catches any future signal listener hidden inside its initializer.
  __test__.resetChildTabReaping();
});

// D21: the pi-native parent link was dropped on purpose. `session-lineage`'s
// newSession() call silenced herdr's per-pane agent-state reporter, so every
// child tab sat at `idle` while actually working. The link now lives in sigma's
// own task record; these assertions keep the killer from creeping back in.
test("no child role loads session-lineage again", async () => {
  const { childExtensions } = await import("../../runtime/modules/subagent/pane-runner.ts");
  const src = join(import.meta.dirname, "../..", "runtime");
  const agentDir = join(process.env.HOME ?? "/tmp", ".pi", "agent");
  for (const role of ["explorer", "librarian", "fixer"] as const) {
    const loaded = childExtensions(role, agentDir, src);
    assert.equal(
      loaded.some((path) => path.includes("session-lineage")),
      false,
      `${role} must not load session-lineage (it silences the lamp, D21)`,
    );
    assert.equal(loaded.some((path) => path.includes("access-guard")), true);
    assert.equal(loaded.some((path) => path.endsWith("generation-bridge.ts")), true, `${role} needs thinking-only heartbeats`);
    assert.equal(loaded.some((path) => path.endsWith(join("child", "self-report.ts"))), true, `${role} needs the optional self_report tool loaded`);
    assert.equal(loaded.every((path) => existsSync(path)), true, "existsSync filtering remains the final allowlist gate");
  }
});

test("children still load herdr's state reporter, which is what lights the lamp", async () => {
  const { childExtensions } = await import("../../runtime/modules/subagent/pane-runner.ts");
  const src = join(import.meta.dirname, "../..", "runtime");
  const agentDir = tempDir("pi-sigma-agent-dir-");
  const reporter = join(agentDir, "extensions", "herdr-agent-state.ts");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(reporter, "// hermetic state reporter fixture\n");
  const loaded = childExtensions("explorer", agentDir, src);
  assert.equal(loaded.includes(reporter), true);
  assert.equal(loaded.some((path) => path.includes("access-guard")), true);
  assert.equal(loaded.some((path) => path.includes("session-lineage")), false);
});

// P1b: loading the `self_report` tool for a child must not *grant* it. The tool
// is `defaultActive: false`, so it is usable only when the role profile's
// `--tools` list names it; a narrowed profile and a view-only reopened tab
// (`VIEW_ONLY_TOOLS`) therefore keep exactly the permissions they had. This is
// static/fixture coverage only — no herdr, no pi, no running child.
test("the self_report tool is loaded for every role but never self-activates", async () => {
  const { childExtensions } = await import("../../runtime/modules/subagent/pane-runner.ts");
  const src = join(import.meta.dirname, "../..", "runtime");
  const agentDir = join(process.env.HOME ?? "/tmp", ".pi", "agent");
  for (const role of ["explorer", "librarian", "fixer"] as const) {
    const loaded = childExtensions(role, agentDir, src);
    assert.equal(
      loaded.some((path) => path.endsWith(join("child", "self-report.ts"))),
      true,
      `${role} must load the optional self_report tool`,
    );
  }
  // Loading the extension is not a grant: the tool ships inactive. Pinned from
  // the tool source (the concurrent protocol/tool task owns the module) so this
  // suite does not gain a runtime import edge on it.
  const toolSrc = readFileSync(join(src, "modules/subagent/child/self-report.ts"), "utf8");
  assert.match(toolSrc, /defaultActive:\s*false/, "self_report must not self-activate; --tools must name it");
  // The view-only reopened tab stays read-only: the fixed allowlist is pinned,
  // and it does not mention self_report.
  const runnerSrc = readFileSync(join(src, "modules/subagent/pane-runner.ts"), "utf8");
  assert.match(runnerSrc, /const VIEW_ONLY_TOOLS = \["read", "grep", "find", "ls"\];/);
  assert.doesNotMatch(toolSrc, /defaultActive:\s*true/, "a self-activating tool would widen every profile");
});

// P1b: the declaration must be read from the *same* settled snapshot/epoch that
// produced the accepted report, and attached only when a report was accepted.
// Static pin of the runner wiring, so a later refactor cannot split the two
// reads or carry a stale declaration across rounds.
test("the runner derives selfReport from the accepted report's own epoch slice", () => {
  const runnerSrc = readFileSync(join(import.meta.dirname, "../..", "runtime/modules/subagent", "pane-runner.ts"), "utf8");
  const start = runnerSrc.indexOf("const settledTranscript =");
  const end = runnerSrc.indexOf("while (report === null && !cancelled)");
  assert.notEqual(start, -1, "settledTranscript() must exist");
  assert.notEqual(end, -1, "the supervision loop must exist");
  const reader = runnerSrc.slice(start, end);
  // One epoch slice feeds both the report verdict and the declaration read.
  assert.match(reader, /const epoch = interruptedAt === null \? entries : entries\.slice\(interruptedEntryCount\);/);
  assert.match(reader, /const report = lastSettledReport\(epoch\);/);
  assert.match(reader, /if \(report !== null\) selfReport = extractSelfReport\(epoch\);/);
  // The terminal result only ever carries this epoch's declaration, and omits
  // the key entirely when there is none (old result shape unchanged).
  assert.match(runnerSrc, /\.\.\.\(report !== null && selfReport !== undefined \? \{ selfReport \} : \{\}\),/);
});

// ────────────────────────────────────────────────────────────── H5 pins ──────
//
// 「blocked 等真人」 must be a *report*, and the supervisor's terminal judgement
// must not learn anything about it. The judgement lives inline in `runPaneChild`
// (no seam to drive it from a unit test), so these pins read the source of the
// one block that may never change — which is exactly what they are for: a future
// edit that lets a label settle a child, or that lets a release reach herdr's
// state machine, fails here before it fails a live run.
const RUNNER_SRC = readFileSync(join(import.meta.dirname, "../..", "runtime/modules/subagent", "pane-runner.ts"), "utf8");

/** The source between two anchors, with the anchors themselves checked first. */
function runnerSlice(from: string, to: string): string {
  const start = RUNNER_SRC.indexOf(from);
  assert.notEqual(start, -1, `anchor gone from pane-runner.ts: ${JSON.stringify(from)}`);
  const end = RUNNER_SRC.indexOf(to, start);
  assert.notEqual(end, -1, `anchor gone from pane-runner.ts: ${JSON.stringify(to)}`);
  return RUNNER_SRC.slice(start, end);
}

test("H5: a waiting label cannot settle a child that is still mid-work", () => {
  const label = buildBlockedLabel("confirm", "Authorize a path outside the authorized roots?");
  // Both facts hold at the same time: the label is a real wait, and the
  // transcript the settle reader looks at is unchanged by it.
  assert.equal(decodeBlockedSignal(label).kind, "sigma:permission");
  const midWork = [user("go"), assistant(text("looking now"), toolCall())];
  assert.equal(lastSettledReport(midWork), null, "a label must not manufacture a report");
  assert.equal(lastSettledReport([...midWork, user("answer"), assistant(text("done"))]), "done");

  // The reader itself never looks at the label: its only inputs are the
  // transcript and the delivered-user-message count.
  const reader = runnerSlice("const settledTranscript = ", "while (report === null && !cancelled)");
  assert.doesNotMatch(reader, /blocked|waiting/i, "settledTranscript() gained a waiting input");
});

test("H5: the terminal judgement is `idle || done` plus a report, and nothing else", () => {
  const settle = runnerSlice('if (statusName === "idle" || statusName === "done") {', "await Promise.race([");
  // The one-line condition, verbatim: this is the block `pane-runner.ts:1245` is
  // forbidden to touch, so the pin asserts the text as well as the isolation.
  assert.match(settle, /^if \(statusName === "idle" \|\| statusName === "done"\) \{/);
  assert.match(settle, /report = await settledTranscript\(\);/);
  assert.match(settle, /failureKind = "missing_report"/);
  for (const waitingOf of [/waitingSince/, /blockedDetail/, /blockedCleared/, /setWaitingMark/, /state_labels/, /decodeBlockedSignal/]) {
    assert.doesNotMatch(settle, waitingOf, "the settle block reads the waiting state");
  }
});

test("H5: clearing the label takes the waiting state and the tab mark down together", () => {
  // The clear branch is driven by "no label", so an empty value is the trigger…
  for (const gone of [undefined, null, "", "   "]) {
    assert.equal(decodeBlockedSignal(gone).kind, null, String(gone));
  }
  // …and that one branch is what drops the marker, the phase detail and the ⏸.
  const clear = runnerSlice("if (waitingSince === null) return;", "await abortable(socket.connect()");
  assert.match(clear, /waitingSince = null;/);
  assert.match(clear, /blockedDetail = null;/);
  assert.match(clear, /blockedCleared: true/);
  assert.match(clear, /setWaitingMark\(false\)/);
  assert.ok(
    clear.indexOf("waitingSince = null") < clear.indexOf("setWaitingMark(false)"),
    "the mark must come down after the state is retired, or a failed rename leaves a stale ⏸",
  );
  // The ⏸ may never outlive the run either: teardown drops it before it renames.
  const teardown = runnerSlice("const teardown = ", "pollTimer = setTimeout(");
  assert.match(teardown, /markedWaiting = false;/);
  assert.match(teardown, /renamePaneAsync\(paneId, toPaneLabel\(options\.role, taskId\.slice\(0, 4\), mark\), options\.signal\)/);
});

test("H5: sigma never drives herdr's blocked state machine", () => {
  // No `herdr:blocked` event, and no `report_agent` with a synthetic state —
  // releasing one measured `done` on 3 of 4 edges (`scripts/spike-blocked*.ts`).
  assert.doesNotMatch(RUNNER_SRC, /emit\(\s*["']herdr:blocked/);
  // Asserted as a *call* (`x.reportAgentState(`): the file's own D21 comment
  // mentions the method by name and must not be mistaken for using it.
  assert.doesNotMatch(RUNNER_SRC, /\.reportAgentState\(/);
  assert.doesNotMatch(RUNNER_SRC, /state:\s*["']blocked/);
  // The waiting fact is read, never written, on the parent side; the only write
  // is the display-only tab mark.
  assert.equal(RUNNER_SRC.includes("reportPaneMetadata"), false, "the parent must not publish a child's label");
});

// The close fence is only as strong as the claim behind it: a claim that lapses
// before the child can have finished leaves a live tab unprotected.
test("a running child's claim outlives its own wall budget plus retention", () => {
  const wall = 24 * 3600; // the clamp ceiling: the old flat TTL expired here
  const ttl = childClaimTtlMs(wall);
  assert.ok(ttl > wall * 1000 + finishedPaneTtl(), `${ttl} must outlive wall + finished-tab retention`);
  assert.equal(childClaimTtlMs(600) < childClaimTtlMs(1800), true, "TTL tracks the budget, monotonic");
  for (const junk of [0, -5, Number.NaN]) {
    assert.ok(childClaimTtlMs(junk) > 0, `${junk} must still yield a positive TTL`);
  }
});
