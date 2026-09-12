/**
 * Offline guards for `scripts/probe-stalled.ts`.
 *
 * The probe itself costs model calls and cannot live in `npm test`, but the
 * parts of it that can rot silently are pure logic, and those are pinned here:
 *
 *  - the injected no-activity budget can never escape the 15-25s window — a
 *    probe that silently falls back to the production 180s would report "no
 *    stall observed" and blame the environment (§16.1: a check that can pass on
 *    nothing is not a check);
 *  - the text handed to a real child carries no shell syntax, because `pane run`
 *    gives the command line to a real shell;
 *  - the reclaim path recognises **only** this run's own tab — the one bug class
 *    that has already bitten twice (D15, D20a) is a cleanup that sweeps a tab it
 *    does not own;
 *  - the probe never drives the verdict by hand: `stalled` must come from the
 *    supervision tick, or the acceptance proves nothing.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BUDGET_MAX_MS,
  BUDGET_MIN_MS,
  COUNT_TASK,
  FOLLOW_UP_CONTINUE,
  FOLLOW_UP_STOP,
  TICK_MS,
  cureMechanism,
  generationDiagnostic,
  stillProducingAtFreeze,
  isOwnChildTab,
  ownTabLabels,
  shellSyntaxIn,
  stalledBudgetMs,
} from "../scripts/probe-stalled.ts";
import { DEFAULT_STALLED_THRESHOLD_MS } from "../runtime/task-manager.ts";

const probeSource = readFileSync(new URL("../scripts/probe-stalled.ts", import.meta.url), "utf8");
/** Source lines that actually execute: doc comments are allowed to *name* a danger. */
const codeLines = probeSource
  .split("\n")
  .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join("\n");

test("the injected budget stays inside the observation window and never reaches the production one", () => {
  assert.equal(stalledBudgetMs({}), BUDGET_MIN_MS + 5_000, "default is the middle of the window");
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "23000" }), 23_000);
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "9000" }), BUDGET_MIN_MS);
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "600000" }), BUDGET_MAX_MS);
  // Garbage falls back instead of disabling the observation.
  for (const garbage of ["", "soon", "0", "-5", "NaN", "Infinity".slice(0, 3)]) {
    assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: garbage }), BUDGET_MIN_MS + 5_000, `garbage: ${garbage}`);
  }
  const budget = stalledBudgetMs({});
  assert.ok(budget < DEFAULT_STALLED_THRESHOLD_MS, "the probe must not wait out the production budget");
  assert.ok(TICK_MS >= 250 && TICK_MS < budget, "the tick samples inside the budget without spinning the loop");
});

test("everything the probe types at a child is free of shell syntax", () => {
  assert.deepEqual(shellSyntaxIn(COUNT_TASK), []);
  assert.deepEqual(shellSyntaxIn(FOLLOW_UP_CONTINUE), []);
  assert.deepEqual(shellSyntaxIn(FOLLOW_UP_STOP), []);
  // Positive control: the guard is not vacuous — it does catch a real command.
  assert.ok(shellSyntaxIn("sleep 90 & echo hi > /tmp/x | cat; ls").length >= 4);
  // The no-tool turn is load-bearing: pi appends its JSONL message only after
  // streaming, while footer counters move until SIGSTOP freezes the process.
  assert.match(COUNT_TASK, /不要调用任何工具/);
  // The target is the duration knob: it must keep one turn running past the
  // probe's 15-25s budget window, so if the child model speeds up this number
  // goes up too (see the fixture docstring for the measured basis).
  assert.match(COUNT_TASK, /4200/);
  // The framing is load-bearing, not decoration (2026-09-10 drift): without it the
  // child read the counting brief as "outside the explorer role", answered with a
  // refusal report and never produced the quiet turn — the probe then failed for a
  // reason that looks like a supervision bug but is not.
  assert.match(COUNT_TASK, /父代理指定/);
  assert.match(COUNT_TASK, /不要因为不属于只读检查角色而早停/);
});

test("only this run's own tab can ever be reclaimed", () => {
  const own = { role: "explorer", taskId: "abcd-0000-1111-2222", tabId: "wA:t99" };
  assert.deepEqual(ownTabLabels("explorer", own.taskId), [
    "\u03c3 explorer\u00b7abcd",
    "\u2713 explorer\u00b7abcd",
    "! explorer\u00b7abcd",
  ]);
  assert.ok(isOwnChildTab({ label: "\u03c3 explorer\u00b7abcd", tab_id: "wA:t99" }, own));
  assert.ok(isOwnChildTab({ label: "\u2713 explorer\u00b7abcd", tab_id: "wA:t99" }, own), "the finished mark is still ours");

  // Every one of these exists in a real workspace while this probe runs.
  assert.equal(isOwnChildTab({ label: "\u03c3 explorer\u00b7ffff", tab_id: "wA:t7" }, own), false, "another parent's child");
  assert.equal(isOwnChildTab({ label: "\u03c3 fixer\u00b726a8", tab_id: "wA:t99" }, own), false, "a different role");
  assert.equal(isOwnChildTab({ label: "\u21ba explorer\u00b7abcd", tab_id: "wA:t99" }, own), false, "a user's read-only view tab");
  assert.equal(isOwnChildTab({ label: "\u03c3 explorer\u00b7abcd", tab_id: "wA:t8" }, own), false, "right label, tab we did not create");
  assert.equal(isOwnChildTab({ tab_id: "wA:t99" }, own), false, "unlabelled tab");
  assert.equal(isOwnChildTab({ label: "\u03c3 explorer\u00b7abcd-x", tab_id: "wA:t99" }, own), false, "no prefix matching");
});

test("generation diagnostics expose token metadata, never pane or transcript text", () => {
  const diagnostic = generationDiagnostic({
    get: () => ({ tokens: { sigma_gen: "8:144", other: "9" } }),
  } as never, "wT:p1");
  assert.equal(diagnostic, 'probe-side generation tokens={"sigma_gen":"8:144","other":"9"}');
});

test("the cure is attributed to the signal that actually produced it", () => {
  assert.equal(
    cureMechanism("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"),
    "transcript mtime rescue (no new progress event)",
    "an unchanged anchor means no fresh activityAt ever arrived",
  );
  assert.equal(
    cureMechanism("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:20.000Z"),
    "progress event (fresh activityAt)",
  );
  assert.equal(
    cureMechanism(
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:20.000Z",
      ["child is producing output: ↑153k↓47k"],
    ),
    "pane liveness (footer counter)",
  );
  assert.equal(
    cureMechanism(
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:20.000Z",
      ["child provider generation heartbeat: 4:99"],
    ),
    "generation heartbeat (provider delta)",
  );
});

test("the probe never raises or clears the marker by hand and never sweeps foreign tabs", () => {
  // Built at runtime so this assertion's own text is not counted as a call.
  const manualVerdict = ["manager", ".", "refresh", "Stalled", "("].join("");
  assert.equal(codeLines.includes(manualVerdict), false, "the verdict must come from the supervision tick only");
  assert.equal(codeLines.includes(["clear", "Stalled"].join("")), false, "the probe must not touch the marker directly");
  for (const foreign of [
    "sweepDeadChildTabs",
    "releaseTranscriptOwner",
    ["herdr", ".", "closeTab", "("].join(""),
    // A raw `herdr tab close` walks straight past the cross-process claim fence.
    "\"tab\", \"close\"",
  ]) {
    assert.equal(codeLines.includes(foreign), false, `${foreign} can reach a tab that is not ours`);
  }
  // Reclaim must go through the fenced helper: this process never created the tab,
  // and the helper is what refuses a tab another live parent owns.
  assert.ok(codeLines.includes(["closeTab", "ViaCli"].join("")), "reclaim must use the fenced close helper");
  // …and it really does inject the seam instead of editing the runtime.
  assert.ok(codeLines.includes("stalledThresholdMs:") && codeLines.includes("stalledTickMs:"));
  assert.ok(codeLines.includes("runChild: runPaneChild"), "a real pane child, not a fake runner");
  assert.ok(codeLines.includes('process.kill(stoppedPid, "SIGSTOP")'), "raise must freeze the real child");
  assert.ok(codeLines.includes('process.kill(stoppedPid, "SIGCONT")'), "cure must resume the same child");
  assert.ok(codeLines.includes("} finally {"), "SIGCONT must be protected by finally");
});

test("the cure leg is only observable while the child is genuinely mid-turn", () => {
  const base = { now: 100_000, lastProducingAt: 99_000, refreshMs: 1_000, settled: false };
  // A fixture child that already answered `child done` cannot be cured by SIGCONT.
  assert.equal(stillProducingAtFreeze({ ...base, settled: true }), false, "a settled child is never a valid freeze");
  assert.equal(stillProducingAtFreeze({ ...base, agentStatus: "idle" }), false, "herdr says the turn ended");
  assert.equal(stillProducingAtFreeze({ ...base, agentStatus: "working" }), true, "mid-turn and a signal 1s old");
  // 3 refresh intervals + 4s of slack: the heartbeat is a cadence, not a stream.
  assert.equal(stillProducingAtFreeze({ ...base, lastProducingAt: 93_000 }), true, "7s stale is exactly the window edge");
  assert.equal(stillProducingAtFreeze({ ...base, lastProducingAt: 92_999 }), false, "just past the window is not mid-turn");
  // A slower heartbeat widens the window instead of faking an invalid fixture.
  assert.equal(stillProducingAtFreeze({ ...base, refreshMs: 15_000, lastProducingAt: 130_000 - 40_000, now: 130_000 }), true);
});
