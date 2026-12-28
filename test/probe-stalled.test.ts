/**
 * Offline guards for `scripts/probe-stalled.ts`.
 *
 * The probe itself costs model calls and cannot live in `bash scripts/test.sh`, but the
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
  armExpectsStall,
  armNeedsForeignLiveness,
  armUsesToolFixture,
  BUDGET_MAX_MS,
  BUDGET_MIN_MS,
  COUNT_TASK,
  FOLLOW_UP_CONTINUE,
  FOLLOW_UP_SILENT_CONTINUE,
  FOLLOW_UP_SILENT_STOP,
  FOLLOW_UP_STOP,
  probeArm,
  probeFixture,
  isOwnChildTab,
  ownTabLabels,
  shellSyntaxIn,
  silentCommandMs,
  silentFixtureFiles,
  SILENT_DEFAULT_MS,
  SILENT_MAX_MS,
  SILENT_MIN_MS,
  SILENT_TASK,
  stillProducing,
  stalledBudgetMs,
  TICK_MS,
  cureMechanism,
  generationDiagnostic,
} from "../scripts/probe-stalled.ts";
import { DEFAULT_STALLED_THRESHOLD_MS } from "../runtime/modules/subagent/task-manager.ts";

const probeSource = readFileSync(new URL("../scripts/probe-stalled.ts", import.meta.url), "utf8");
/** Source lines that actually execute: doc comments are allowed to *name* a danger. */
const codeLines = probeSource
  .split("\n")
  .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join("\n");

test("the injected budget stays inside the observation window and never reaches the production one", () => {
  // The middle of the band, derived from the band: retuning the knob must not
  // break the test that guards it.
  assert.equal(stalledBudgetMs({}), (BUDGET_MIN_MS + BUDGET_MAX_MS) / 2, "default is the middle of the window");
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "12000" }), 12_000);
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "3000" }), BUDGET_MIN_MS);
  assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: "600000" }), BUDGET_MAX_MS);
  // Garbage falls back instead of disabling the observation.
  for (const garbage of ["", "soon", "0", "-5", "NaN", "Infinity".slice(0, 3)]) {
    assert.equal(stalledBudgetMs({ PI_SIGMA_PROBE_STALLED_MS: garbage }), (BUDGET_MIN_MS + BUDGET_MAX_MS) / 2, `garbage: ${garbage}`);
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
  // streaming, while footer counters only move when a whole message lands.
  assert.match(COUNT_TASK, /不要调用任何工具/);
  // The target is the duration knob: one turn has to outlive the widest legal
  // window (~16s). The binding ceiling is the provider output budget, not this
  // number: measured 22.8KB / 21s of stream at 4200, and an 11s turn at 20000, so
  // turning it up past a full message buys nothing (see the fixture docstring).
  // A floor parsed out of the string, so retuning the knob cannot break the test
  // that guards it - which is what a hard-coded /4200/ did.
  const target = Number(COUNT_TASK.match(/数到\s*(\d+)/)?.[1] ?? 0);
  assert.ok(target >= 3_000, `COUNT_TASK must outlive the widest window; got a target of ${target}`);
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
  // Nothing is injected into the child's process any more. Measured 2026-09-13:
  // SIGSTOP made herdr drop the child's agent record within 0.1s of the freeze in
  // 3/3 runs, and a steer to the resumed child came back `agent_not_found` - so
  // the "frozen child" negative control was really measuring "a child herdr no
  // longer sees", and its cure leg could not be observed at all. The arms below
  // differ only by the runtime's own two switches.
  assert.equal(
    /process\.kill\([^,]+,\s*"SIG/.test(codeLines),
    false,
    "the probe must not signal-inject into a live child",
  );
  assert.ok(codeLines.includes("probeArm("), "the A/B must read the runtime's own switches, not its own flag");
});

test("the arm is decided by the runtime's own two switches", () => {
  // `rescued` is the shipped shape; `unrescued` needs BOTH channels off, because
  // either one alone still proves the child is generating. The values are matched
  // the way the runtime reads them: an empty `PI_SIGMA_GENERATION_BRIDGE` means
  // enabled, and only footer `0` switches the pane sampling off.
  assert.equal(probeArm({}), "rescued", "defaults are the shipped shape");
  assert.equal(probeArm({ PI_SIGMA_GENERATION_BRIDGE: "0" }), "rescued", "footer motion alone still counts");
  assert.equal(probeArm({ PI_SIGMA_PANE_LIVENESS_AFTER_MS: "0" }), "rescued", "the heartbeat alone still counts");
  assert.equal(
    probeArm({ PI_SIGMA_PANE_LIVENESS_AFTER_MS: "0", PI_SIGMA_GENERATION_BRIDGE: "0" }),
    "unrescued",
    "no channel left: this is the pre-fix shape",
  );
  // The tool pair is a different silence, judged by the runtime's own switch.
  assert.equal(probeArm({ PI_SIGMA_PROBE_FIXTURE: "tool" }), "tool");
  assert.equal(probeArm({ PI_SIGMA_PROBE_FIXTURE: "tool", PI_SIGMA_TOOL_INFLIGHT: "0" }), "tool-unrescued");
  // `=0` alone does not invent a tool arm: with the counting fixture the child
  // never calls a tool, so the ceiling switch changes nothing observable.
  assert.equal(probeArm({ PI_SIGMA_TOOL_INFLIGHT: "0" }), "rescued");
  assert.equal(probeFixture({}), "count", "the default fixture is the thinking-only turn");
  assert.equal(probeFixture({ PI_SIGMA_PROBE_FIXTURE: "TOOL " }), "tool", "read the way the runtime reads its switches");
  assert.equal(probeFixture({ PI_SIGMA_PROBE_FIXTURE: "soon" }), "count", "junk is the default, not a silent tool arm");
});

test("the tool arms keep the A/B discipline: one switch apart, and never self-certifying", () => {
  assert.deepEqual(
    ["rescued", "unrescued", "tool", "tool-unrescued"].map(armExpectsStall),
    [false, true, false, true],
    "the negative controls must be marked, the rescued shapes must not",
  );
  assert.deepEqual(
    ["rescued", "unrescued", "tool", "tool-unrescued"].map(armUsesToolFixture),
    [false, false, true, true],
  );
  // The circularity guard: only the shipped `rescued` arm may vouch for its own
  // liveness with the channels it is claiming are live.
  assert.deepEqual(
    ["rescued", "unrescued", "tool", "tool-unrescued"].map(armNeedsForeignLiveness),
    [false, true, true, true],
    "an arm must not conclude the child is alive from the signal under test",
  );
});

test("the silent-command fixture is a real npm script that prints nothing while it waits", () => {
  const files = silentFixtureFiles(45_000);
  assert.deepEqual(Object.keys(files).sort(), ["package.json", "silent.js"]);
  const pkg = JSON.parse(files["package.json"]) as { scripts: Record<string, string> };
  // The command the measured false positive ran, spelled the same way.
  assert.equal(pkg.scripts.silent, "node silent.js");
  const script = files["silent.js"];
  assert.match(script, /setTimeout/u, "the wait is a timer, so nothing is ever written");
  assert.match(script, /45000/u, "the duration is baked in from the probe's own budget");
  const writeAt = script.indexOf("process.stdout.write");
  assert.equal(writeAt, script.lastIndexOf("process.stdout.write"), "exactly one write");
  assert.ok(
    writeAt > script.indexOf("setTimeout("),
    "the write happens only when the timer fires - nothing is printed while it waits",
  );
  assert.doesNotMatch(script, /console\./u, "no chatter while it waits");
  assert.doesNotMatch(script, /[`$]/u, "no template-literal/expansion syntax: the fixture text is never a shell hole");
});

test("the silent fixture's duration is clamped inside the observation window and the child's wall", () => {
  assert.equal(silentCommandMs({}), SILENT_DEFAULT_MS);
  assert.equal(silentCommandMs({ PI_SIGMA_PROBE_SILENT_MS: "70000" }), 70_000);
  // Too short and the command returns before the window closes, which would make
  // "no marker" a vacuity; too long and the child runs out of wall clock.
  assert.equal(silentCommandMs({ PI_SIGMA_PROBE_SILENT_MS: "1000" }), SILENT_MIN_MS);
  assert.equal(silentCommandMs({ PI_SIGMA_PROBE_SILENT_MS: "9999999" }), SILENT_MAX_MS);
  for (const garbage of ["", "soon", "0", "-5", "NaN"]) {
    assert.equal(silentCommandMs({ PI_SIGMA_PROBE_SILENT_MS: garbage }), SILENT_DEFAULT_MS, garbage);
  }
  // The silence must outlive the widest legal window, including the re-arm ticks.
  assert.ok(SILENT_MIN_MS > 3 * (BUDGET_MAX_MS + 2 * TICK_MS + 1_000), "a short window can never outrun the fixture");
  assert.ok(SILENT_MAX_MS < 300_000, "the fixture stays inside the run tool's own default wall");
});

test("the tool arm's child-facing text is shell-free and says what it is measuring", () => {
  assert.deepEqual(shellSyntaxIn(SILENT_TASK), []);
  assert.deepEqual(shellSyntaxIn(FOLLOW_UP_SILENT_CONTINUE), []);
  assert.deepEqual(shellSyntaxIn(FOLLOW_UP_SILENT_STOP), []);
  // The command itself, because that shape is the whole fixture.
  assert.match(SILENT_TASK, /npm run silent/u, "it must run the silent command, not print for a while");
  // The framing lessons from the counting arm apply verbatim: without it the child
  // reads a strange brief as "outside this role" and answers instead of working.
  assert.match(SILENT_TASK, /父代理指定/u);
  assert.match(SILENT_TASK, /不要因为不属于只读检查角色而早停/u);
  // And it must forbid the workarounds that would end the silence early.
  assert.match(SILENT_TASK, /不要中断/u);
  assert.match(SILENT_TASK, /后台/u);
});

test("a cure is attributed to the tool heartbeat when that is what produced it", () => {
  assert.equal(
    cureMechanism(
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:20.000Z",
      ["child tool execution heartbeat: 4:0:t7"],
    ),
    "child tool heartbeat (tool in flight)",
  );
  // Provider deltas keep their own attribution: the two channels stay separable in
  // the report even when both are moving.
  assert.equal(
    cureMechanism(
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:20.000Z",
      ["child tool execution heartbeat: 4:0:t7", "child provider generation heartbeat: 5:9"],
    ),
    "generation heartbeat (provider delta)",
  );
});

test("every verdict needs a child that is still generating when the window closes", () => {
  const base = { now: 100_000, lastProducingAt: 99_000, refreshMs: 1_000, settled: false };
  // A fixture child that already answered `child done` proves nothing either way.
  assert.equal(stillProducing({ ...base, settled: true }), false, "a settled child is not a live window");
  assert.equal(stillProducing({ ...base, agentStatus: "idle" }), false, "herdr says the turn ended");
  assert.equal(stillProducing({ ...base, agentStatus: "working" }), true, "mid-turn and a signal 1s old");
  // 3 refresh intervals + 4s of slack: the heartbeat is a cadence, not a stream.
  assert.equal(stillProducing({ ...base, lastProducingAt: 93_000 }), true, "7s stale is exactly the window edge");
  assert.equal(stillProducing({ ...base, lastProducingAt: 92_999 }), false, "just past the window is not mid-turn");
  // A slower heartbeat widens the window instead of faking an invalid fixture.
  assert.equal(stillProducing({ ...base, refreshMs: 15_000, lastProducingAt: 130_000 - 40_000, now: 130_000 }), true);
});
