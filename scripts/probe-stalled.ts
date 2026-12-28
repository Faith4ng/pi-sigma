/**
 * F1 acceptance on a REAL herdr child (DESIGN-v2 §12 H2 "stalled 只报不杀",
 * §15 3f/3g): the verdict must be *observed*, must *cure*, and must never act.
 *
 *   node scripts/probe-stalled.ts
 *
 * Why a probe at all: `test/subagent/stalled.test.ts` already pins the arithmetic, but it
 * does so against a fake runner that hangs on command and a caller that hands
 * `refreshStalled()` synthetic timestamps. That cannot answer the question H2
 * actually has — what does a silence verdict look like when the thing being
 * watched is a real pi TUI in a real herdr tab, streaming a real model turn that
 * the supervision code cannot see inside? `probe:pane`'s checks do not look at
 * `stalled` at all, so this keeps the report-only raise/cure path proven against
 * a real child, with nothing injected into that child at all.
 *
 * So this script drives the *production* path end to end:
 *   `TaskManager` + `runPaneChild` → real child tab,
 *   the real supervision `setInterval`, and a *small injected budget*
 *   (`stalledThresholdMs`, the same seam `test/subagent/stalled.test.ts` uses) so the
 *   verdict is reachable in 20s instead of the production 180s.
 *
 * Checks (four arms of one A/B, same script - see `scripts/test.sh`'s sibling
 * probe commands in README.md (verification), or the npm aliases `probe:stalled:ab`):
 *   arm `rescued`       — the shipped thinking-only shape: provider-delta
 *                         heartbeat and pane footer motion are both live.
 *   arm `unrescued`     — the pre-fix shape, reached by turning exactly those two
 *                         channels off (`PI_SIGMA_PANE_LIVENESS_AFTER_MS=0` +
 *                         `PI_SIGMA_GENERATION_BRIDGE=0`). Same code, same task text,
 *                         same provider, same model: only the evidence differs.
 *   arm `tool`          — the shape no provider channel can see: a fixer runs
 *                         `npm run silent`, a command that prints nothing for its
 *                         whole length. Expected verdict: NO marker, because the
 *                         child's own tool heartbeat keeps the token moving.
 *   arm `tool-unrescued`— the same fixture with `PI_SIGMA_TOOL_INFLIGHT=0`, i.e.
 *                         today's behaviour: no child heartbeat and no parent
 *                         transcript fallback. Expected verdict: MARKED. This is
 *                         the measured false positive (task `0a0e4527`), reproduced
 *                         on a shortened clock instead of a 300s wait.
 *                         The fixture's own precondition is independent of the
 *                         channel under test: the probe reads the child transcript
 *                         and requires an assistant message whose tool call has no
 *                         result yet.
 *
 *   0c produces — the child reached real work: a producing signal on either
 *                provider channel, or (tool arms) herdr `working` with the
 *                command's tool call still unanswered in its transcript.
 *   0d clear?   — no marker was up when the observation window opened.
 *   1  judges    — one silence, two expectations: the rescued arms (`rescued`,
 *                `tool`) must NOT be marked within budget + 2 ticks, the
 *                negative-control arms (`unrescued`, `tool-unrescued`) must be
 *                marked inside that same window. Nothing is injected into the
 *                child to get there.
 *   1b judges  — the verdict came from the supervision tick alone: this file
 *                never calls `refreshStalled()` itself (an anti-cheat guard on
 *                the probe, not on the runtime).
 *   1c live?   — the child was still generating as the window closed; every
 *                verdict above is meaningless without it, so it is asserted on
 *                its own rather than hiding inside a failed `1`.
 *   2  cures    — the stall-expecting arms only: the marker is not sticky, the next
 *                real signal sheds it with no `stalled:` residue. Not a claim that
 *                the child self-heals - the follow-up that starts the next turn is
 *                itself a transcript write. `rescued` and `tool` claim the stronger
 *                thing by never raising a marker at all.
 *   3  acts on nothing — still `running`, same pid, abort signal never fired,
 *                the child's pane still alive, no prompt beyond the one the leg
 *                above declares out loud.
 *   4  (observation only, §15 3e) — does the transcript the record points at
 *                still exist on disk, and what else carries this session uuid?
 *                `transcriptActivityMs()` reads that file's mtime as an activity
 *                signal; if it is a ghost, the "long tool call is not a hang"
 *                rescue is dead. `3i` is collecting that evidence independently,
 *                so this line reports facts and asserts nothing.
 *   5  finished by us — the child is closed by *this probe* (a stop follow-up,
 *                falling back to an explicit parent-side cancel), and the only
 *                tab we ever close is the one whose label carries our run id.
 *
 * A leg whose precondition is missing - the fixture's turn ended before the
 * window closed - reports itself as `SKIPPED (not observable)` and is counted in
 * the summary line, so a short model answer can neither become a green nor spray
 * five downstream failures that read like supervision bugs.
 *
 * Boundary discipline: another parent's child may be alive in this workspace
 * while this runs. Nothing here calls `sweepDeadChildTabs()` and nothing closes
 * a tab by `σ` prefix — the reclaim path matches one exact recorded tab id.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generationRefreshMs, toolInFlightEnabled, toolInFlightMaxMs } from "../runtime/modules/subagent/child/generation-bridge.ts";
import { closeTabViaCli, detectContext, Herdr } from "../runtime/sigma/herdr.ts";
import { removeTaskScratchRoot } from "../runtime/sigma/path-policy.ts";
import { GENERATION_PHASE, paneBackendAvailable, paneChildTabExists, PANE_LIVENESS_PHASE, paneLivenessSignature, runPaneChild, TOOL_PHASE, transcriptToolInFlightMs } from "../runtime/modules/subagent/pane-runner.ts";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { releaseTabClaim } from "../runtime/sigma/tab-claims.ts";
import { DEFAULT_STALLED_THRESHOLD_MS, TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import type { ProgressUpdate } from "../runtime/modules/subagent/types.ts";

// ───────────────────────────────────────────────────────── injected budget ────

/** The window the task allows itself to be observed in: 15-25s of real time. */
/**
 * The acceptance band, and the reason it is this wide and no wider: the budget
 * has to fit *inside* one real model turn, and that is the binding limit - not
 * production's number. A turn is capped by the provider's max output tokens,
 * measured here at 22.8KB of streamed text in 21s before the child stopped on its
 * own; asking for 20000 instead of 4200 made it stop at 11s, so the count target
 * is not a knob you can turn up without end. With a window of
 * `budget + 2 ticks + 1s`, an 8-14s band keeps at least 5s of margin between the
 * widest window and the shortest measured turn. None of this changes what is being
 * judged: `stalledThresholdMs` is the same seam the unit test drives, and every
 * number here stays far below production's 45s no-cost window.
 */
export const BUDGET_MIN_MS = 8_000;
export const BUDGET_MAX_MS = 14_000;
export const BUDGET_DEFAULT_MS = 11_000;

/** Clamp an override into the band above; garbage falls back to the default. */
export function stalledBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PI_SIGMA_PROBE_STALLED_MS);
  const wanted = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : BUDGET_DEFAULT_MS;
  return Math.min(BUDGET_MAX_MS, Math.max(BUDGET_MIN_MS, wanted));
}

/**
 * The supervision tick. Production default is 5s (`STALLED_TICK_MS`); 500ms here
 * only shortens *how long we wait to notice*, never the budget itself, and it is
 * the same injection seam the unit test uses (`stalledTickMs`).
 */
export const TICK_MS = 500;

/** Which half of the acceptance A/B this process is running. */
export type ProbeArm = "rescued" | "unrescued" | "tool" | "tool-unrescued";

/**
 * Which silence this arm is about: a thinking-only turn with no tool at all
 * (`count`), or a tool that executes and prints nothing (`tool`).
 *
 * The fixture is a probe input — which task text and which role the probe
 * dispatches — and never a runtime seam, so it is named explicitly. What the arm
 * then *judges* still comes from the runtime's own switches: `tool` versus
 * `tool-unrescued` is read back from `PI_SIGMA_TOOL_INFLIGHT`, exactly the way
 * `rescued` versus `unrescued` is read back from the footer and bridge switches.
 */
export function probeFixture(env: NodeJS.ProcessEnv = process.env): "count" | "tool" {
  return (env.PI_SIGMA_PROBE_FIXTURE ?? "").trim().toLowerCase() === "tool" ? "tool" : "count";
}

export function probeArm(env: NodeJS.ProcessEnv = process.env): ProbeArm {
  if (probeFixture(env) === "tool") return toolInFlightEnabled(env) ? "tool" : "tool-unrescued";
  const footerOff = (env.PI_SIGMA_PANE_LIVENESS_AFTER_MS ?? "").trim() === "0";
  const bridgeOff = (env.PI_SIGMA_GENERATION_BRIDGE ?? "").trim().toLowerCase() === "0";
  return footerOff && bridgeOff ? "unrescued" : "rescued";
}

/** The two arms whose whole claim is "this silence must be reported". */
export function armExpectsStall(arm: ProbeArm): boolean {
  return arm === "unrescued" || arm === "tool-unrescued";
}

/** The two arms that watch a tool, not a thinking-only turn. */
export function armUsesToolFixture(arm: ProbeArm): boolean {
  return arm === "tool" || arm === "tool-unrescued";
}

/**
 * Arms whose liveness cannot be witnessed by the channel they are measuring:
 * `unrescued` switches that channel off by construction, and `tool`/`tool-unrescued`
 * would otherwise conclude "the child is alive" from the very signal under test.
 * Those three fall back to herdr's own `working` (plus, for `tool-unrescued`, the
 * transcript's unanswered tool call), which is weaker and labelled wherever it
 * is printed. Only `rescued` may use its own producing signals.
 */
export function armNeedsForeignLiveness(arm: ProbeArm): boolean {
  return arm !== "rescued";
}

/**
 * Explain a missing footer signal from the probe's side. The runner's `note()`
 * only reaches the caller when the run settles, so mid-run "the footer cannot
 * be parsed" and "the child died" look identical. This reads the same window the
 * runner reads and reports only what the extractor made of it - sizes and the
 * signature, never the child's text.
 */
export function footerDiagnostic(paneId: string | undefined): string {
  if (!paneId) return "footer=<no pane id yet>";
  try {
    const screen = execFileSync(
      "herdr",
      ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "8"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const lines = screen.split("\n").length;
    return `probe-side footer: ${screen.length}B/${lines} lines, signature=${JSON.stringify(paneLivenessSignature(screen) ?? "none")}`;
  } catch (error: any) {
    return `probe-side footer: unreadable (${String(error?.message ?? error).slice(0, 120)})`;
  }
}

/** Parent-side raw metadata diagnostic; tokens contain no message body. */
export function generationDiagnostic(herdr: Herdr, paneId: string | undefined): string {
  if (!paneId) return "probe-side generation: <no pane id yet>";
  try {
    const tokens = herdr.get(paneId)?.tokens;
    return `probe-side generation tokens=${JSON.stringify(tokens ?? null)}`;
  } catch (error: any) {
    return `probe-side generation: unreadable (${String(error?.message ?? error).slice(0, 120)})`;
  }
}

/**
 * Is the child still generating *right now*?
 *
 * Every verdict this probe prints depends on that: a child that ended its turn
 * makes "not marked" trivially true and "marked, then cured" unobservable. The
 * fixture ("count to N, no tools") is a *duration* knob the model may not
 * honour - measured 2026-09-13, a child reported `child done` 7s into a run that
 * had passed its liveness gate at 6.6s - so the gate is a precondition, not a
 * hope. A production signal is fresh for a few refresh intervals, and any
 * `child done`/`child unknown` observation or a herdr state that is no longer
 * `working` ends the window's validity immediately.
 */
export function stillProducing(input: {
  now: number;
  lastProducingAt: number;
  refreshMs: number;
  settled: boolean;
  /** herdr's own view; anything but `working` means the turn ended. */
  agentStatus?: string;
}): boolean {
  if (input.settled) return false;
  if (input.agentStatus !== undefined && input.agentStatus !== "working") return false;
  return input.now - input.lastProducingAt <= 3 * input.refreshMs + 4_000;
}

/**
 * What the child is asked to do: one long, quiet, perfectly normal turn. No
 * tools, so pi does not append its transcript message while it streams (now a
 * measured fact, not a hypothesis). That is exactly the shape the two arms argue
 * about: with the heartbeat and footer motion live the turn is provably active;
 * with both switched off the same turn looks like nothing happened at all.
 * Deliberately free of shell metacharacters: the pane's shell is a real shell and
 * the task text is typed into it.
 *
 * 2026-09-10 drift, worth remembering before rewriting this string: a bare
 * "count to 1200" brief (no framing) got read as "pure output generation, which
 * is not the explorer role" — the child answered with a refusal report in 14.7s
 * and never went quiet, so the marker could not be raised and checks 1/1b/2/3
 * failed for a reason that had nothing to do with supervision. Child-facing text
 * is part of this fixture's contract, so it now says out loud that the parent
 * asked for this task, that no report sections are wanted, and that a role
 * boundary is not a reason to stop: this probe measures silence, not compliance.
 * The count target is a duration knob, not a correctness check - it has to keep
 * one turn running longer than the widest legal window (`BUDGET_MAX_MS` plus two
 * ticks plus slack, ~16s), because both arms' legs are skipped as NOT OBSERVABLE
 * when the child finishes first. Measured basis, same model, three readings: 4200
 * numbers took ~70s on 2026-09-10 (~63/s) and ~21s on 2026-09-13 (22.8KB of
 * assistant text in 21s, ~200/s), and 20000 made it stop even earlier at 11s - the
 * turn is capped by the provider's output budget, so the target only has to clear
 * the window comfortably, and the probe ends the turn with its own stop
 * follow-up either way.
 */
export const COUNT_TASK = "本题是父代理指定的通路探针任务，只考输出，不需要报告小节，也不要因为不属于只读检查角色而早停或改写成报告。不要调用任何工具，不要读文件，不要提问，直接从 1 开始，每行只写一个整数，一直数到 4200 才允许停，中途不要解释、不要总结、不要写标题。";
export const FOLLOW_UP_CONTINUE = "父侧确认：继续往下数，不要停，也不要回复任何解释文字。";
export const FOLLOW_UP_STOP = "父侧收尾：立刻停止数数，只回复一行 STALLED-PROBE-END";

/** Shell metacharacters that must never appear in text we type into a pane. */
export const SHELL_SYNTAX = ["|", "&", ">", "<", ";", "&&", "||", "$(", "`", "\n", "\r"];

/** Offending tokens in `text` (empty array = safe to hand to the pane shell). */
export function shellSyntaxIn(text: string): string[] {
  return [...new Set(SHELL_SYNTAX.filter((token) => text.includes(token)))];
}

/**
 * The labels this run's own child tab can carry: `σ` while it works, `✓` when it
 * reported, `!` when the runner gave up. Exact match, never a prefix scan — a
 * prefix scan is how another parent's child gets closed (D15/D20a lesson).
 */
export function ownTabLabels(role: string, taskId: string): string[] {
  const short = taskId.slice(0, 4);
  return ["\u03c3", "\u2713", "!"].map((mark) => `${mark} ${role}\u00b7${short}`);
}

/** Is this tab ours to close? */
export function isOwnChildTab(
  tab: { label?: unknown; tab_id?: unknown },
  own: { role: string; taskId: string; tabId: string },
): boolean {
  return ownTabLabels(own.role, own.taskId).includes(String(tab.label ?? "")) && String(tab.tab_id ?? "") === own.tabId;
}

/** How the marker actually got cured. */
export function cureMechanism(
  lastActivityBefore: string | undefined,
  lastActivityAfter: string | undefined,
  phasesAfter: readonly string[] = [],
): "generation heartbeat (provider delta)" | "child tool heartbeat (tool in flight)" | "pane liveness (footer counter)" | "progress event (fresh activityAt)" | "transcript mtime rescue (no new progress event)" {
  if (lastActivityBefore === lastActivityAfter) return "transcript mtime rescue (no new progress event)";
  if (phasesAfter.some((phase) => phase.startsWith(GENERATION_PHASE))) return "generation heartbeat (provider delta)";
  if (phasesAfter.some((phase) => phase.startsWith(TOOL_PHASE))) return "child tool heartbeat (tool in flight)";
  return phasesAfter.some((phase) => phase.startsWith(PANE_LIVENESS_PHASE))
    ? "pane liveness (footer counter)"
    : "progress event (fresh activityAt)";
}

// ─────────────────────────────────────────────────────────── the tool fixture ──

/**
 * The task text for the `tool` arms. Same framing discipline as `COUNT_TASK` (a
 * bare imperative got read as "outside this role" and refused, which measures
 * nothing), and just as deliberately free of shell metacharacters.
 *
 * It asks for one specific command because the shape under test is *a tool that
 * prints nothing*: the child's own `run` tool buffers its output, so nothing
 * reaches pi between `tool_execution_start` and `tool_execution_end`, no delta
 * fires, the transcript does not move, and the footer counters stay put. That is
 * the 304s false positive of task `0a0e4527`, and `silent.js` is its shortened
 * twin: a `setTimeout` that outlives the whole observation window.
 */
export const SILENT_TASK = "本题是父代理指定的通路探针任务，考的是子侧工具心跳，不需要报告小节，也不要因为不属于只读检查角色而早停或改写成报告。现在就用 run 工具在你的工作区目录里执行 npm run silent 这一条命令，命令的超时传 120 秒；它会安静地跑完再返回，不要中断它、不要改写它、不要用后台。看到它返回以后，只回复一行 SILENT-PROBE-END。";

/** The follow-up that starts the next turn on a tool arm (see `FOLLOW_UP_CONTINUE`). */
export const FOLLOW_UP_SILENT_CONTINUE = "父侧确认：命令已经返回，现在只回复一行 SILENT-PROBE-CONT，不要再执行任何命令。";

/** The tool arm's closing prompt: the counting one would ask for a stop that does not exist here. */
export const FOLLOW_UP_SILENT_STOP = "父侧收尾：不要再执行任何命令，只回复一行 SILENT-PROBE-END。";

/** How long the fixture's command stays silent. Comfortably over the widest window. */
export const SILENT_MIN_MS = 50_000;
export const SILENT_MAX_MS = 180_000;
export const SILENT_DEFAULT_MS = 60_000;

/** Clamp the silence: short enough to finish inside the child's wall, long enough to outlive the window. */
export function silentCommandMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PI_SIGMA_PROBE_SILENT_MS);
  const wanted = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : SILENT_DEFAULT_MS;
  return Math.min(SILENT_MAX_MS, Math.max(SILENT_MIN_MS, wanted));
}

/** `package.json` whose only script is the silent one, so the child runs `npm run silent`. */
export function silentFixtureFiles(silentMs: number): Record<string, string> {
  return {
    "package.json": `${JSON.stringify({
      name: "sigma-silent-fixture",
      version: "0.0.0",
      private: true,
      scripts: { silent: "node silent.js" },
    }, null, 2)}\n`,
    // Nothing is printed while it waits: a bare `setTimeout` is the whole script,
    // which is what makes the tool call silent rather than merely slow. `npm run`
    // wraps it in `sh -c node silent.js`, the exact process tree the measured
    // false positive had. The closing line is plain concatenation, not a template
    // literal, so the fixture text stays free of `$`/backtick expansion syntax.
    "silent.js": [
      "// Written by scripts/probe-stalled.ts - a perfectly normal command that says nothing.",
      `const SILENT_MS = ${silentMs};`,
      "setTimeout(() => {",
      "  process.stdout.write(\"silent-fixture done after \" + SILENT_MS + \"ms\" + String.fromCharCode(10));",
      "}, SILENT_MS);",
      "",
    ].join("\n"),
  };
}

/**
 * Write the fixture into its own scratch directory (never the repo, never another
 * parent's workspace) and return the path to hand the child as `workspaceRoot`.
 */
export function createSilentFixtureWorkspace(root: string, silentMs: number): string {
  mkdirSync(root, { recursive: true });
  for (const [name, body] of Object.entries(silentFixtureFiles(silentMs))) {
    writeFileSync(join(root, name), body, "utf8");
  }
  return realpathSync(root);
}

// ────────────────────────────────────────────────────────────── probe harness ──

const results: { name: string; ok: boolean; detail: string }[] = [];
const t0 = Date.now();
const mark = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${mark()}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function observe(name: string, detail: string): void {
  console.log(`OBSERVE [${mark()}] ${name} — ${detail}`);
}

function log(line: string): void {
  console.log(`        [${mark()}] ${line}`);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  intervalMs = 100,
): Promise<{ ok: boolean; detail: string }> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return { ok: true, detail: `${label} after ${Date.now() - started}ms` };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { ok: false, detail: `${label} never happened within ${timeoutMs}ms` };
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Raw `herdr tab list`, exactly as the CLI prints it. */
function rawTabList(): string {
  try {
    return execFileSync("herdr", ["tab", "list"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error: any) {
    return `herdr tab list failed: ${error?.message ?? error}`;
  }
}

/** Transcript forensics for one session id (§15 3e/3i). */
function transcriptFacts(sessionDir: string, sessionId: string, recordedPath: string | undefined): {
  recorded: string | undefined;
  exists: boolean;
  recordedSize: number;
  recordedAgeSeconds: number;
  uuidFiles: string[];
  userMessages: number;
} {
  let uuidFiles: string[] = [];
  try {
    uuidFiles = readdirSync(sessionDir)
      .filter((name) => name.includes(sessionId))
      .map((name) => {
        const stats = statSync(join(sessionDir, name));
        return `${name} (${stats.size}B, mtime ${Math.round((Date.now() - stats.mtimeMs) / 1000)}s ago)`;
      });
  } catch {
    uuidFiles = ["<session dir unreadable>"];
  }
  let exists = false;
  let recordedSize = 0;
  let recordedAgeSeconds = -1;
  let userMessages = 0;
  if (recordedPath && existsSync(recordedPath)) {
    exists = true;
    const stats = statSync(recordedPath);
    recordedSize = stats.size;
    recordedAgeSeconds = Math.round((Date.now() - stats.mtimeMs) / 1000);
    for (const line of readFileSync(recordedPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as any;
        if (entry?.type === "message" && entry?.message?.role === "user") userMessages += 1;
      } catch {
        // A partially written tail line is normal while the child streams.
      }
    }
  }
  return { recorded: recordedPath, exists, recordedSize, recordedAgeSeconds, uuidFiles, userMessages };
}

// ─────────────────────────────────────────────────────────────────────── main ──

async function main(): Promise<void> {
  process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
  // The acceptance budget is 15-25s, below production's 45s no-cost window. A
  // 1s sampling cadence keeps "the child is streaming" distinguishable from "the
  // child went quiet" inside a window this short; neither number changes what is
  // being judged, only how fast we can see it.
  process.env.PI_SIGMA_PANE_LIVENESS_AFTER_MS ??= "1000";
  process.env.PI_SIGMA_GENERATION_REFRESH_MS ??= "1000";
  const arm = probeArm();
  const usesTool = armUsesToolFixture(arm);
  const foreignLiveness = armNeedsForeignLiveness(arm);
  const expectsStall = armExpectsStall(arm);
  const role = usesTool ? "fixer" : "explorer";
  const taskText = usesTool ? SILENT_TASK : COUNT_TASK;
  const continueText = usesTool ? FOLLOW_UP_SILENT_CONTINUE : FOLLOW_UP_CONTINUE;
  const stopText = usesTool ? FOLLOW_UP_SILENT_STOP : FOLLOW_UP_STOP;
  const silentMs = silentCommandMs();

  const budgetMs = stalledBudgetMs();
  const budgetSeconds = Math.round(budgetMs / 1000);
  const context = detectContext();
  const herdr = new Herdr(context);

  const gate = await paneBackendAvailable();
  check("0 pane backend gate (a real herdr child is possible)", gate.available, gate.reason ?? "available");
  if (!gate.available) process.exit(1);

  // Everything below is typed into a real shell (`pane run` hands the command to
  // bash, and the task text travels into the child's prompt), so the gate on the
  // text we send is a hard one, not a style rule.
  const unsafe = [
    ["count task", COUNT_TASK],
    ["silent task", SILENT_TASK],
    ["count follow-up", FOLLOW_UP_CONTINUE],
    ["count stop", FOLLOW_UP_STOP],
    ["silent follow-up", FOLLOW_UP_SILENT_CONTINUE],
    ["silent stop", FOLLOW_UP_SILENT_STOP],
  ]
    .filter(([, text]) => shellSyntaxIn(text).length > 0)
    .map(([name, text]) => `${name}: ${shellSyntaxIn(text).join(",")}`);
  check("0b child-facing text carries no shell syntax", unsafe.length === 0, unsafe.join(" | ") || "no | & > < ; $( backtick or newline in any of the six texts");

  const parentWorkspace = realpathSync(join(import.meta.dirname, ".."));
  // Same temp session dir as `probe:pane`; the store/parent session are per run
  // so this probe can never read another parent's ledger.
  const sessionDir = "/tmp/sigma-h1/sessions";
  const runRoot = join("/tmp/sigma-h1", `probe-stalled-${randomUUID().slice(0, 8)}`);
  const parentSessionPath = join(runRoot, "parent.jsonl");
  mkdirSync(join(runRoot, "sessions"), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(parentSessionPath, "{}\n", "utf8");

  // The tool arms dispatch a *fixer* into a throwaway fixture workspace of our
  // own — never this repo, never another parent's tree — whose only script is a
  // command that stays quiet for `silentMs`. `npm run silent` is the measured
  // shape: npm → sh -c node silent.js → node silent.js, alive and printing
  // nothing, which is exactly what `ps` showed during task `0a0e4527`.
  const workspace = usesTool
    ? createSilentFixtureWorkspace(join(runRoot, "silent-fixture"), silentMs)
    : parentWorkspace;
  if (usesTool) {
    log(`silent fixture workspace=${workspace}: package.json(silent) + silent.js (${silentMs}ms of no output)`);
    // Pin the ceiling well clear of this arm's window, so what is being measured
    // is "the heartbeat rescued a live tool" and not "the ceiling had not arrived
    // yet". The ceiling itself is pinned by unit tests, not by a 15-minute probe.
    process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = String(Math.max(toolInFlightMaxMs(), 10 * budgetMs));
    log(`tool ceiling PI_SIGMA_TOOL_INFLIGHT_MAX_MS=${process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS} (window is ${budgetMs + 2 * TICK_MS + 1_000}ms)`);
  }

  // The pane gate above is the only backend gate; if it passed, pane is what runs.

  // ── the observation buffers ────────────────────────────────────────────────
  const progressEvents: Array<{ at: number; phase: string; activityAt?: string; stalled: boolean; status: string }> = [];
  const stallReports: Array<{ at: number; idleSeconds: number; thresholdSeconds: number }> = [];
  const transitions: string[] = [];
  let lastSignature = "";
  let closedTabs: string[] = [];
  // The window reports the marker's own arrival time (a `waitFor` that times out
  // says only "never"), sampled at 100ms - 4% of the shortest budget we allow.
  let markerFirstSeenAt = 0;

  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: parentWorkspace,
    sessionDir,
    store: new StateStore(runRoot),
    runChild: runPaneChild,
    // §15 3f: the injection seam. Everything else is production code paths.
    stalledThresholdMs: budgetMs,
    stalledTickMs: TICK_MS,
    // P1 liveness gate (same wiring as `runtime/modules/subagent/extension.ts`): a *pane* child is
    // alive while its own tab exists. The probe spawns a real child tab and
    // waits for it before any verdict, so this can only ever confirm "alive"
    // for the watched child; a herdr
    // that cannot tell returns `undefined` and the pure time judgment stands.
    isChildAlive: (task) => paneChildTabExists(task.role, task.taskId),
    onActivityStalled: (task, info) => {
      stallReports.push({ at: Date.now(), ...info });
      log(`onActivityStalled fired: ${task.taskId.slice(0, 8)} idle=${info.idleSeconds}s threshold=${info.thresholdSeconds}s (report-only callback)`);
    },
  });

  // Witness for "nobody else's surface moved": the full tab strip as it was
  // before this run touched anything.
  const tabsBefore = herdr.listTabs().map((tab) => `${tab.tab_id}=${tab.label}`);
  log(`tabs present before spawn: ${tabsBefore.join(", ") || "none"}`);

  log(`arm=${arm} role=${role} budget=${budgetMs}ms (production default ${DEFAULT_STALLED_THRESHOLD_MS}ms), tick=${TICK_MS}ms, backend=pane`);
  log(`state=${runRoot} sessions=${sessionDir}`);
  log(`child-side switches as seen by this parent: bridge=${process.env.PI_SIGMA_GENERATION_BRIDGE ?? "default-on"} refresh=${generationRefreshMs()}ms tool-inflight=${toolInFlightEnabled() ? "on" : "off"} tool-ceiling=${toolInFlightMaxMs()}ms`);

  const spawned = manager.spawn(
    {
      role,
      task: taskText,
      title: usesTool ? "3f stalled 静默工具取证（只报不杀）" : "3f stalled 真实孩子取证（只报不杀）",
      timeoutSeconds: 420,
      workspaceRoot: usesTool ? workspace : undefined,
    },
    {
      allowedReadRoots: ["/tmp"],
      allowedWriteRoots: [],
      onUpdate: (task, update: ProgressUpdate) => {
        progressEvents.push({
          at: Date.now(),
          phase: update.detail ? `${update.phase}: ${update.detail}` : update.phase,
          activityAt: update.activityAt,
          stalled: task.stalled === true,
          status: task.status,
        });
      },
    },
  );
  const task = spawned.task;
  const taskId = task.taskId;
  log(`spawned task=${taskId} duplicate=${spawned.duplicateSuppressed}`);

  await waitFor(() => Boolean(task.attempts.at(-1)?.attemptId), 15_000, "attempt id assigned");
  const attempt = task.attempts.at(-1);
  const sessionId = attempt?.sessionId ?? "";
  const expectedLabels = ownTabLabels(role, taskId);

  // The abort controller TaskManager hands the runner. Reaching a private field
  // is deliberate: "the stalled path never pulled this trigger" is the whole
  // claim, and the only honest witness is the signal itself.
  const controller = (manager as unknown as { active: Map<string, AbortController> }).active.get(taskId);

  // ── the child must be a real one before anything else means anything ──────
  const pidSeen = await waitFor(() => pidAlive(task.pid), 90_000, "child pid alive (runner onStarted)");
  log(`${pidSeen.detail}; pid=${task.pid}`);
  const tabSeen = await waitFor(
    () => herdr.listTabs().some((tab) => expectedLabels.includes(String(tab.label ?? ""))),
    30_000,
    `own tab ${expectedLabels[0]}`,
  );
  log(tabSeen.detail);
  const ownTab = herdr.listTabs().find((tab) => expectedLabels.includes(String(tab.label ?? "")));
  const paneId = (herdr.snapshot().panes ?? []).find((pane) => pane.tab_id === ownTab?.tab_id)?.pane_id;

  // A transition trail is the evidence; a single boolean read is not.
  const sampler = setInterval(() => {
    const entry = manager.board().active.find((candidate) => candidate.taskId === taskId);
    if (task.stalled === true && markerFirstSeenAt === 0) markerFirstSeenAt = Date.now();
    const signature = [task.status, task.stalled === true, task.currentPhase ?? ""].join("|");
    if (signature !== lastSignature) {
      lastSignature = signature;
      const line = `status=${task.status} stalled=${task.stalled === true} phase=${JSON.stringify(entry?.phase ?? task.currentPhase ?? "")} lastActivityAt=${task.lastActivityAt ?? "none"}`;
      transitions.push(`[${mark()}] ${line}`);
      log(line);
    }
  }, 100);

  // ── liveness, per arm ─────────────────────────────────────────────────────
  // A child that already ended its turn makes "not marked" trivially true and
  // "marked, then cured" unobservable, so this is a precondition and not a
  // report. The arms cannot share one witness: `unrescued` switches off the very
  // channels that produce one, and the `tool` pair is *about* the channel that a
  // `rescued`-style witness would lean on — so they fall back to what herdr still
  // shows (the turn has not ended, the child's own pi still reports `working`)
  // plus the child transcript's unanswered tool call. Weaker, and labelled as such
  // wherever it is printed. Footer motion and the provider-delta heartbeat stay
  // independent channels in `rescued`: requiring footer motion would recreate the
  // thinking-only false positive this whole phase exists to remove.
  const livenessEvents = () => progressEvents.filter((event) => event.phase.startsWith(PANE_LIVENESS_PHASE)).length;
  const generationEvents = () => progressEvents.filter((event) => event.phase.startsWith(GENERATION_PHASE)).length;
  const toolEvents = () => progressEvents.filter((event) => event.phase.startsWith(TOOL_PHASE)).length;
  /**
   * The tool arms' precondition, witnessed *outside* the channel under test: the
   * child's own transcript ends in an assistant message whose tool call has no
   * result yet. If that is true, the child really is inside a silent tool, and
   * "no marker" or "marker" is a verdict about supervision rather than about a
   * child that never started the command.
   */
  const silentToolInFlight = () => transcriptToolInFlightMs(task.childSessionPath) !== undefined;
  const settledSeen = () => transitions.some((line) => /child (done|unknown)/.test(line));
  const producingAt = () => Math.max(
    0,
    ...progressEvents
      .filter((event) => event.phase.startsWith(PANE_LIVENESS_PHASE)
        || event.phase.startsWith(GENERATION_PHASE)
        || event.phase.startsWith(TOOL_PHASE))
      .map((event) => event.at),
  );
  const agentStatusNow = () => herdr.listAgents().find((agent) => agent.tab_id === ownTab?.tab_id)?.agent_status;
  const livenessGate = foreignLiveness
    ? armUsesToolFixture(arm)
      ? "herdr `working` + an unanswered toolCall in the child transcript (this arm's own channel is what is being judged)"
      : "herdr `working` + no `child done` (this arm's own channels are off by design)"
    : "a producing signal within 3 refresh intervals + 4s";
  const liveAt = (now: number) => stillProducing({
    now,
    // `rescued` is the one arm allowed to vouch for itself with its own signals;
    // every other arm's producing channel is the thing under test or switched off
    // by construction, so the gate falls back to herdr's level plus a witness that
    // does not come from that channel at all.
    lastProducingAt: foreignLiveness ? now : producingAt(),
    refreshMs: generationRefreshMs(),
    settled: settledSeen() || (usesTool && !silentToolInFlight()),
    agentStatus: agentStatusNow(),
  });
  const liveEvidence = () => `gate=${livenessGate}; last producing signal ${producingAt() ? `${(Math.round((Date.now() - producingAt()) / 100) / 10).toFixed(1)}s ago` : "none in this arm"}, settled=${settledSeen()}, herdr=${agentStatusNow() ?? "none"}${usesTool ? `, transcript toolCall unanswered=${silentToolInFlight()}` : ""}`;

  // Every arm needs the child to be *inside its work* before the window opens, but
  // not the same witness: `rescued` may vouch for itself with the two channels it
  // is claiming are live, the `unrescued` pair cannot see any channel of its own,
  // and the tool pair must prove the *command* started — which the child's own
  // transcript answers, independent of the token under test.
  const producing = usesTool
    ? await waitFor(
      () => agentStatusNow() === "working" && silentToolInFlight() && (arm === "tool" ? toolEvents() >= 2 : true),
      120_000,
      arm === "tool"
        ? "herdr working + an unanswered toolCall + tool heartbeats"
        : "herdr working + an unanswered toolCall (no tool heartbeat by construction)",
    )
    : arm === "rescued"
      ? await waitFor(() => livenessEvents() >= 2 || generationEvents() >= 2, 30_000, "footer motion or generation heartbeat observed")
      : await waitFor(() => agentStatusNow() === "working", 30_000, "herdr reports the child's turn as working");
  check(
    `0c [${arm}] the child reached a real turn`,
    producing.ok,
    `${producing.detail} (footer events=${livenessEvents()}, generation events=${generationEvents()}, tool events=${toolEvents()}) ${footerDiagnostic(paneId)}; ${generationDiagnostic(herdr, paneId)}`,
  );
  const stalledBeforeWindow = task.stalled === true;
  if (!expectsStall) {
    // Anti-false-green for the arms whose claim is "never marked": if the marker
    // is already up here, the window below proves nothing.
    check(
      `0d the healthy ${usesTool ? "tool-running" : "streaming"} child was not marked stalled before the window opened`,
      !stalledBeforeWindow,
      stalledBeforeWindow
        ? `stalled was already true when the window opened (anchor ${task.lastActivityAt ?? "never"}) — this is the original false positive; neither footer, provider delta nor tool heartbeat cured it`
        : "marker still clear as the window opened",
    );
  } else {
    // In the negative-control arms a marker that is already up is the subject of
    // the measurement, not a failure, so it is reported rather than asserted.
    observe(`0d [${arm}] marker state as the window opened`, `stalled=${stalledBeforeWindow} anchor=${task.lastActivityAt ?? "never"} (an early marker is what this arm exists to produce)`);
  }



  // ── 1. one silence, two verdicts, and only the arm decides which ───────────
  // Nothing is injected into the child here. The window is budget + two ticks,
  // and the paired arms are expected to *disagree* about the same shape: that pair
  // is the causal claim. It replaces the SIGSTOP injection that used to stand
  // here, which measured 3/3 `child done` within 0.1s of the freeze - stopping a
  // child drops it out of herdr's agent registry, so the raise was contaminated
  // and the cure leg was structurally unobservable (a steer to a frozen-then-
  // resumed child comes back `agent_not_found`). The same discipline is why the
  // `tool` pair differs by one runtime switch and nothing else: same fixture
  // directory, same `npm run silent`, same role, same budget.
  const windowStartedAt = Date.now();
  // The acceptance window. Both arms' claims live or die by it, which is what
  // BUDGET_MIN_MS..BUDGET_MAX_MS is sized against: a real turn here runs ~20s
  // before the provider's output cap ends it, so the widest window has to stay a
  // few seconds short of that or every leg below reports NOT OBSERVABLE.
  const windowMs = budgetMs + 2 * TICK_MS + 1_000;
  // Record the arrival inside the predicate: a 100ms poll beats the 100ms
  // sampler by a hair, and "when did the marker land" is the number this arm is
  // about, so it must not depend on which of the two saw it first.
  const raised = await waitFor(() => {
    const up = task.stalled === true;
    if (up && markerFirstSeenAt === 0) markerFirstSeenAt = Date.now();
    return up;
  }, windowMs, `marker raised within ${windowMs}ms of the window opening`);
  const windowClosedAt = Date.now();
  const raisedAfterMs = markerFirstSeenAt ? markerFirstSeenAt - windowStartedAt : -1;
  const producingInWindow = liveAt(windowClosedAt);
  const boardEntry = manager.board().active.find((entry) => entry.taskId === taskId);
  const silenceSeconds = Math.round((windowClosedAt - Date.parse(task.lastActivityAt ?? task.createdAt)) / 1000);
  const expectedReports = expectsStall ? 1 : 0;
  // A leg that cannot be observed must not become a green. When the fixture's
  // turn ended before the window did, "not marked" is a vacuity and "marked then
  // cured" has nothing to cure - both arms share that limit, so it is stated once
  // and every dependent leg routes through here: it reports itself as skipped and
  // the summary counts them, while `1c` stays a real failure that explains why.
  let skippedLegs = 0;
  const leg = (name: string, ok: boolean, detail: string, observable: boolean): void => {
    if (observable) check(name, ok, detail);
    else {
      skippedLegs += 1;
      observe(`${name} SKIPPED (not observable)`, `${detail}; the fixture's turn ended first, so this leg could not have failed either way`);
    }
  };
  check(
    "1c the child was still generating as the window closed (every verdict needs this)",
    producingInWindow,
    `${liveEvidence()}; if this fails, the legs below are skipped - re-run${usesTool ? ", or raise PI_SIGMA_PROBE_SILENT_MS so the command outlives the window" : ", or raise the count target in COUNT_TASK"}`,
  );
  leg(
    `1 [${arm}] the tick reads a live child's silence as ${expectsStall ? "a stall" : "no stall at all"}`,
    Boolean(producingInWindow
      && boardEntry
      && (expectsStall
        ? raised.ok
          && boardEntry.stalled === true
          && (boardEntry.stalledForSeconds ?? 0) >= budgetSeconds
          && /^stalled:/.test(boardEntry.phase ?? "")
        : !raised.ok && boardEntry.stalled !== true)
      && stallReports.length === expectedReports
      && boardEntry.status === "running"),
    [
      expectsStall
        ? `stalled=${boardEntry?.stalled} for=${boardEntry?.stalledForSeconds}s budget=${boardEntry?.stalledAfterSeconds}s phase=${JSON.stringify(boardEntry?.phase)} raised=${raisedAfterMs}ms into the window ${raised.detail}`
        : `stalled=${boardEntry?.stalled} reports=${stallReports.length} across ${Math.round((windowClosedAt - windowStartedAt) / 1000)}s of a live ${usesTool ? "silent tool" : "turn"} ${raised.detail}`,
      `status=${boardEntry?.status ?? "no board row"} silence=${silenceSeconds}s events(footer=${livenessEvents()}, generation=${generationEvents()}, tool=${toolEvents()}) ${liveEvidence()}`,
    ].join(" "),
    producingInWindow,
  );

  // Snapshot the child *as the verdict lands*: everything check 3 asserts later
  // is compared against this moment, not against a remembered idea.
  const atStall = {
    pid: task.pid,
    status: task.status,
    phase: task.currentPhase,
    lastActivityAt: task.lastActivityAt,
    aborted: controller?.signal.aborted ?? null,
    paneLive: paneId ? herdr.isPaneLive(paneId) : false,
    agentStatus: agentStatusNow() ?? "none",
    transcript: transcriptFacts(sessionDir, sessionId, task.childSessionPath),
  };
  log(`at verdict: pid=${atStall.pid} status=${atStall.status} pane=${paneId} herdr=${atStall.agentStatus} aborted=${atStall.aborted}`);
  log(`at verdict: transcript=${atStall.transcript.recorded} exists=${atStall.transcript.exists} size=${atStall.transcript.recordedSize}B mtime=${atStall.transcript.recordedAgeSeconds}s ago users=${atStall.transcript.userMessages}`);

  // ── 1b. the verdict is not our own doing ──────────────────────────────────
  const needle = ["manager", ".", "refresh", "Stalled", "("].join("");
  const selfSource = readFileSync(new URL(import.meta.url), "utf8");
  const manualVerdicts = selfSource.split("\n").filter((line) => line.includes(needle) && !line.includes("needle")).length;
  leg(
    "1b the verdict came from the supervision tick alone",
    manualVerdicts === 0 && stallReports.length === expectedReports,
    `manual ${needle} calls in this file=${manualVerdicts}, tick interval=${TICK_MS}ms, reports=${stallReports.length} (expected ${expectedReports}), ${liveEvidence()}`,
    producingInWindow,
  );
  // ── 2. the marker must never be sticky ─────────────────────────────────────
  // The rescued arms never have a marker to clear, so for them this leg *is* the
  // claim: nothing was ever marked and nothing was cleared by us. In the
  // negative-control arms the turn may already have ended while we were watching
  // (the count target is a duration knob capped by the provider's output budget,
  // the silent command is one too), so a follow-up starts a new turn. State what
  // that can and cannot prove: it shows the next real signal sheds the marker with
  // no `stalled:` residue; it cannot claim the child self-healed, because
  // delivering the follow-up is itself a transcript write by the child's pi - the
  // measured run cured 0.9s after the steer was acked, with no progress event.
  // The stronger claim is the rescued arms'.
  let followUpSent = false;
  let cureEventStart = 0;
  let cured = { ok: true, detail: "no cure leg in this arm: nothing was ever marked" };
  if (expectsStall && raised.ok) {
    cureEventStart = progressEvents.length;
    if (usesTool) {
      // Nothing is sent here. The fixture's own command ends on a timer, and the
      // child's next turn is what has to shed the marker — a stronger claim than
      // the counting arm's cure, which needs a follow-up to start a turn at all.
      cured = await waitFor(
        () => task.stalled === false,
        silentMs + 60_000,
        "marker cleared by the child's own next turn (no follow-up was sent on this arm)",
      );
    } else {
      followUpSent = true;
      const sentAt = Date.now();
      try {
        const delivery = await manager.sendMessage(taskId, continueText);
        log(`cure follow-up ${delivery.ackedAt
          ? `acked after ${((Date.parse(delivery.ackedAt) - sentAt) / 1000).toFixed(1)}s (queued=${delivery.queued})`
          : `NOT ACKED: ${delivery.warning ?? delivery.error ?? "no ack"}`}`);
      } catch (error: any) {
        log(`cure follow-up threw: ${error?.message ?? error}`);
      }
      cured = await waitFor(() => task.stalled === false, 40_000, "marker cleared by the child's next turn");
    }
  }
  const phasesAfterCure = progressEvents.slice(cureEventStart).map((event) => event.phase);
  const mechanism = cureMechanism(atStall.lastActivityAt, task.lastActivityAt, phasesAfterCure);
  const phaseAfterCure = task.currentPhase ?? "";
  const boardAfterCure = manager.board().active.find((entry) => entry.taskId === taskId);
  leg(
    "2 the marker is gone without any stalled phase residue, and nothing was cleared by us",
    Boolean(cured.ok
      && task.stalled === false
      && task.status === "running"
      && !/^stalled:/.test(phaseAfterCure)
      && (boardAfterCure === undefined || boardAfterCure.stalled === false)),
    `${cured.detail}; cure via ${mechanism}; phase=${JSON.stringify(phaseAfterCure)} lastActivityAt=${task.lastActivityAt ?? "none"}; post-window phases=${phasesAfterCure.join(" -> ") || "none"}`,
    // A stall-expecting arm needs a marker to cure, a rescued arm needs a live
    // turn to prove there was nothing to clear - and either way the child must
    // still be mid-run now: a task that settled during the wait left nothing for
    // anybody to clear, which is no more a supervision verdict than a frozen child was.
    producingInWindow && task.status === "running" && (!expectsStall || raised.ok),
  );
  const afterCure = transcriptFacts(sessionDir, sessionId, task.childSessionPath);
  log(`after cure: transcript users=${atStall.transcript.userMessages} -> ${afterCure.userMessages}; mtime=${afterCure.recordedAgeSeconds}s ago`);

  // ── 3. 没动手 ──────────────────────────────────────────────────────────────
  const untouchedPid = task.pid === atStall.pid && pidAlive(task.pid);
  const neverAborted = atStall.aborted === false && (controller?.signal.aborted ?? true) === false;
  const stillLivePane = paneId ? herdr.isPaneLive(paneId) : false;
  const ownTabStillThere = Boolean(ownTab && herdr.listTabs().some((tab) => tab.tab_id === ownTab.tab_id));
  // The stalled feature itself injects nothing; a cure leg declares exactly one
  // follow-up prompt and nothing else. Anything beyond that is the supervision
  // path taking an action it has no authority to take.
  const promptDelta = afterCure.userMessages - atStall.transcript.userMessages;
  const extraPrompts = promptDelta - (followUpSent ? 1 : 0);
  leg(
    "3 nothing acted: running, same pid, abort never fired, child still alive",
    Boolean(untouchedPid
      && neverAborted
      && stillLivePane
      && ownTabStillThere
      && task.status === "running"
      && atStall.status === "running"
      && task.error === undefined
      && stallReports.length === expectedReports
      && extraPrompts <= 0),
    [
      `arm=${arm}`,
      `status=${atStall.status}->${task.status}`,
      `pid ${atStall.pid}->${task.pid} unchanged=${untouchedPid} alive=${pidAlive(task.pid)}`,
      `abort fired=${controller?.signal.aborted ?? "no controller"}`,
      `pane ${paneId ?? "?"} live=${stillLivePane} tab there=${ownTabStillThere} herdr=${atStall.agentStatus}`,
      `transcript user messages +${promptDelta} (cure leg declared=${followUpSent ? 1 : 0}), unexplained=${extraPrompts}`,
      `error=${task.error ?? "none"}`,
    ].join(" "),
    producingInWindow,
  );

  // ── 4. 不 nag 幽灵（observation only, §15 3e/3i）──────────────────────────
  const ghost = transcriptFacts(sessionDir, sessionId, task.childSessionPath);
  observe(
    "4 is the transcript the record points at a real file (never asserted)",
    `childSessionPath=${ghost.recorded ?? "unset"} existsOnDisk=${ghost.exists} size=${ghost.recordedSize}B mtime=${ghost.recordedAgeSeconds}s ago; attempt.sessionPath=${attempt?.sessionPath ?? "unset"}; files in ${sessionDir} carrying uuid ${sessionId}: ${ghost.uuidFiles.join(" | ") || "none"}`,
  );
  observe(
    "4b how the verdict was timed (activityAt resolution)",
    progressEvents.length
      ? `${progressEvents.length} progress events (footer=${livenessEvents()}, generation=${generationEvents()}, tool=${toolEvents()}), gaps ${gaps(progressEvents).join("/")}s; lastActivityAt=${task.lastActivityAt ?? "none"} (ms-precision ISO); stall noticed ${stallReports.length ? Math.round((stallReports[0].at - Date.parse(atStall.lastActivityAt ?? "")) / 1000) : -1}s after the anchor, tick=${TICK_MS}ms, budget=${budgetMs}ms; ${generationDiagnostic(herdr, paneId)}`
      : "no progress events reached the parent at all",
  );

  // ── 5. 收尾：由本探针结束，不是被 stalled 逻辑杀的 ─────────────────────────
  let endedBy: string;
  try {
    await manager.sendMessage(taskId, stopText);
  } catch (error: any) {
    log(`stop follow-up threw: ${error?.message ?? error}`);
  }
  const stopSignal = new AbortController().signal;
  const settled = await manager.awaitTerminal(taskId, stopSignal, 150);
  if (!settled) {
    log("the child did not settle after the stop follow-up; closing it explicitly with manager.cancel()");
    await manager.cancel(taskId, "probe-stalled finished observing; closing my own child");
    await manager.awaitTerminal(taskId, stopSignal, 60);
    endedBy = "manager.cancel (called by this probe, after every observation was recorded)";
  } else {
    endedBy = `the child settled on its own (status=${settled.task.status}) and this probe closed its tab`;
  }
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const settledTask = manager.get(taskId);
  const stillStalledAfterSettle = settledTask?.stalled === true;

  console.log(`[tabs] herdr tab list before reclaim: ${rawTabList()}`);
  closedTabs = reclaimOwnTab(herdr, { role, taskId, tabId: ownTab?.tab_id ?? "" });
  const tabsNow = herdr.listTabs().map((tab) => `${tab.tab_id}=${tab.label}`);
  const leftovers = tabsNow.filter((entry) => /^[\u03c3\u2713\u21ba]/.test(entry.split("=").slice(1).join("=")));
  // A foreign tab can legitimately vanish (its own parent finished it on a TTL).
  // This is a witness that *we* did not sweep anyone, so it is compared against
  // the full current list and printed, never asserted.
  const foreignVanished = tabsBefore.filter((entry) => {
    const id = entry.split("=")[0];
    return id !== ownTab?.tab_id && !tabsNow.some((tab) => tab.startsWith(`${id}=`));
  });

  check(
    "5 the child was finished by this probe and only its own tab was closed",
    Boolean(!stillStalledAfterSettle
      && closedTabs.length <= 1
      && closedTabs.every((entry) => entry.endsWith(ownTab?.tab_id ?? "\u0000"))
      && (settledTask?.status === "completed" || settledTask?.status === "cancelled")
      && manager.board().active.length === 0),
    `ended by ${endedBy}; status=${settledTask?.status}; marker cleared with the child=${!stillStalledAfterSettle}; closed=[${closedTabs.join(", ") || "runner still retaining, nothing to close"}]; other sigma/✓/↺ tabs left alone=[${leftovers.join(", ") || "none"}]`,
  );
  if (foreignVanished.length) {
    observe("5b foreign tabs that vanished during this run (not closed by us)", foreignVanished.join(", "));
  }

  // Leave nothing of ours running or cluttering the temp namespace, except the
  // transcripts and the ledger: those *are* the evidence this probe exists to
  // produce (§15 3e/3i reads them).
  if (settledTask?.scratchRoot) {
    try {
      removeTaskScratchRoot(settledTask.scratchRoot);
      log(`removed this task's scratch root ${settledTask.scratchRoot}`);
    } catch (error: any) {
      log(`scratch cleanup failed: ${error?.message ?? error}`);
    }
  }
  observe("left behind on purpose", `ledger ${runRoot}; transcript(s): ${ghost.uuidFiles.join(", ") || "none"}`);

  clearInterval(sampler);
  console.log(`\n[transitions] ${transitions.length} marker/status changes`);
  for (const line of transitions) console.log(`  ${line}`);
  console.log(`[phases] ${progressEvents.map((event) => `${Math.round((event.at - t0) / 1000)}s:${event.phase.split(":")[0]}`).join(" -> ")}`);

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n[${arm}] ${results.length - failed.length}/${results.length} checks passed${skippedLegs ? `, ${skippedLegs} legs NOT OBSERVABLE (fixture turn ended first)` : ""} in ${mark()}`);
  process.exit(failed.length ? 1 : 0);
}

/** Close exactly one tab: the one this run created and recorded. */
function reclaimOwnTab(herdr: Herdr, own: { role: string; taskId: string; tabId: string }): string[] {
  const tabId = own.tabId;
  const expectedLabels = ownTabLabels(own.role, own.taskId);
  if (!tabId) return [];
  const closed: string[] = [];
  const tabs = herdr.listTabs();
  // `isOwnChildTab` needs BOTH the exact label of this run's task id and the
  // exact tab id we recorded. No prefix scan, no "all σ tabs", no sweep.
  const mine = tabs.filter((tab) => isOwnChildTab(tab, own));
  if (!mine.length) {
    log(`no tab to close: ${tabId} is gone or carries a label outside ${expectedLabels.join("/")}`);
    releaseTabClaim(tabId);
    return closed;
  }
  for (const tab of mine) {
    try {
      // Through the fenced CLI helper: this process does not own the tab (the
      // runner's handle does), and closing the tab is what ends pi anyway — but a
      // claim held live by another parent still means it is not ours to close.
      closeTabViaCli(tab.tab_id);
      closed.push(`${tab.label}=${tab.tab_id}`);
    } catch (error: any) {
      log(`close ${tab.tab_id} failed: ${error?.message ?? error}`);
    }
  }
  releaseTabClaim(tabId);
  return closed;
}

/** Seconds between consecutive progress events — the activity clock's own grain. */
function gaps(events: Array<{ at: number }>): number[] {
  const out: number[] = [];
  for (let index = 1; index < events.length; index += 1) out.push(Math.round((events[index].at - events[index - 1].at) / 1000));
  return out;
}

// Importable without spawning anything: `test/probe-stalled.test.ts` exercises
// the pure helpers above (budget clamping, shell-free child text, tab matching).
const invoked = process.argv[1] && (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invoked) {
  main().catch((error) => {
    console.error("PROBE CRASHED:", error?.stack ?? error?.message ?? error);
    process.exit(1);
  });
}
