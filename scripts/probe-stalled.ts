/**
 * F1 acceptance on a REAL herdr child (DESIGN-v2 §12 H2 "stalled 只报不杀",
 * §15 3f/3g): the verdict must be *observed*, must *cure*, and must never act.
 *
 *   node scripts/probe-stalled.ts
 *
 * Why a probe at all: `test/stalled.test.ts` already pins the arithmetic, but it
 * does so against a fake runner that hangs on command and a caller that hands
 * `refreshStalled()` synthetic timestamps. That cannot answer the question H2
 * actually has — what does a silence verdict look like when the thing being
 * watched is a real pi TUI in a real herdr tab whose process is deliberately
 * frozen? `probe:pane`'s checks do not look at `stalled` at all, so this keeps
 * the report-only raise/cure path proven against a real child.
 *
 * So this script drives the *production* path end to end:
 *   `TaskManager` + `runPaneChild` → real child tab,
 *   the real supervision `setInterval`, and a *small injected budget*
 *   (`stalledThresholdMs`, the same seam `test/stalled.test.ts` uses) so the
 *   verdict is reachable in 20s instead of the production 180s.
 *
 * Checks:
 *   1  raises  — SIGSTOP freezes pane/footer/transcript together, then the real
 *                board gets `stalled === true` within the injected budget.
 *   1b raises  — the verdict came from the supervision tick alone: this file
 *                never calls `refreshStalled()` itself (an anti-cheat guard on
 *                the probe, not on the runtime).
 *   2  cures   — SIGCONT lets a genuine child signal clear the marker within a
 *                pane supervision tick, and the phase loses `stalled: …`.
 *   3  acts on nothing — still `running`, same pid, abort signal never fired,
 *                the child's pane still alive, no extra prompt injected.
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
 * Boundary discipline: another parent's child may be alive in this workspace
 * while this runs. Nothing here calls `sweepDeadChildTabs()` and nothing closes
 * a tab by `σ` prefix — the reclaim path matches one exact recorded tab id.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generationRefreshMs } from "../runtime/child/generation-bridge.ts";
import { closeTabViaCli, detectContext, Herdr } from "../runtime/herdr.ts";
import { removeTaskScratchRoot } from "../runtime/path-policy.ts";
import { GENERATION_PHASE, paneBackendAvailable, paneChildTabExists, PANE_LIVENESS_PHASE, paneLivenessSignature, runPaneChild } from "../runtime/pane-runner.ts";
import { StateStore } from "../runtime/storage.ts";
import { releaseTabClaim } from "../runtime/tab-claims.ts";
import { DEFAULT_STALLED_THRESHOLD_MS, TaskManager } from "../runtime/task-manager.ts";
import type { ProgressUpdate } from "../runtime/types.ts";

// ───────────────────────────────────────────────────────── injected budget ────

/** The window the task allows itself to be observed in: 15-25s of real time. */
export const BUDGET_MIN_MS = 15_000;
export const BUDGET_MAX_MS = 25_000;
export const BUDGET_DEFAULT_MS = 20_000;

/** Clamp an override into the 15-25s window; garbage falls back to the default. */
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
 * Is the child still generating at the moment we freeze it?
 *
 * The cure leg asserts "one activity signal after SIGCONT clears the marker
 * within a pane tick", which is only observable while the child is mid-turn. The
 * probe's fixture ("count to N, no tools") is a *duration* knob the model may
 * not honour: measured 2026-09-13, `0c` passed at 6.6s and the child reported
 * `child done` at 7s, so SIGSTOP froze an already-settled child and check 2
 * failed for a reason that reads like a supervision bug but is a fixture one.
 * A production signal is only fresh for a few refresh intervals, and any
 * `child done`/`child unknown` observation ends the leg's validity immediately.
 */
export function stillProducingAtFreeze(input: {
  now: number;
  lastProducingAt: number;
  refreshMs: number;
  settled: boolean;
  /** herdr's own view at freeze time; anything but `working` means the turn ended. */
  agentStatus?: string;
}): boolean {
  if (input.settled) return false;
  if (input.agentStatus !== undefined && input.agentStatus !== "working") return false;
  return input.now - input.lastProducingAt <= 3 * input.refreshMs + 4_000;
}

/**
 * What the child is asked to do: one long, quiet, perfectly normal turn. No
 * tools, so pi does not append its transcript message while it streams (now a
 * measured fact, not a hypothesis). A generation heartbeat (or, where
 * available, changing footer counters) establishes a healthy baseline before
 * this fixture deliberately freezes all signals. Deliberately free of shell
 * metacharacters: the pane's shell is a real shell and the task text is typed
 * into it.
 *
 * 2026-09-10 drift, worth remembering before rewriting this string: a bare
 * "count to 1200" brief (no framing) got read as "pure output generation, which
 * is not the explorer role" — the child answered with a refusal report in 14.7s
 * and never went quiet, so the marker could not be raised and checks 1/1b/2/3
 * failed for a reason that had nothing to do with supervision. Child-facing text
 * is part of this fixture's contract, so it now says out loud that the parent
 * asked for this task, that no report sections are wanted, and that a role
 * boundary is not a reason to stop: this probe measures silence, not compliance.
 * The count target is a duration knob, not a correctness check — it has to keep
 * one turn running longer than `stalledBudgetMs()`, so a faster child model means
 * a bigger number here. Measured basis (2026-09-10, fixture child): 1200 numbers
 * ≈ 19s, i.e. ~63/s — right at the 20s window, which is why it is 4200 now
 * (≈ 70s expected, still > budget at twice that speed, and the probe's settle
 * wait is 150s).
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
): "generation heartbeat (provider delta)" | "pane liveness (footer counter)" | "progress event (fresh activityAt)" | "transcript mtime rescue (no new progress event)" {
  if (lastActivityBefore === lastActivityAfter) return "transcript mtime rescue (no new progress event)";
  if (phasesAfter.some((phase) => phase.startsWith(GENERATION_PHASE))) return "generation heartbeat (provider delta)";
  return phasesAfter.some((phase) => phase.startsWith(PANE_LIVENESS_PHASE))
    ? "pane liveness (footer counter)"
    : "progress event (fresh activityAt)";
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
  // The acceptance budget is 15-25s, below production's 45s no-cost window.
  // Sample sooner here so we can witness one moving footer before SIGSTOP and
  // then time a true all-signals freeze against the unchanged injected budget.
  process.env.PI_SIGMA_PANE_LIVENESS_AFTER_MS ??= "1000";
  process.env.PI_SIGMA_GENERATION_REFRESH_MS ??= "1000";

  const budgetMs = stalledBudgetMs();
  const budgetSeconds = Math.round(budgetMs / 1000);
  const context = detectContext();
  const herdr = new Herdr(context);

  const gate = paneBackendAvailable();
  check("0 pane backend gate (a real herdr child is possible)", gate.available, gate.reason ?? "available");
  if (!gate.available) process.exit(1);

  // Everything below is typed into a real shell (`pane run` hands the command to
  // bash, and the task text travels into the child's prompt), so the gate on the
  // text we send is a hard one, not a style rule.
  const unsafe = [["task", COUNT_TASK], ["follow-up", FOLLOW_UP_CONTINUE], ["stop", FOLLOW_UP_STOP]]
    .filter(([, text]) => shellSyntaxIn(text).length > 0)
    .map(([name, text]) => `${name}: ${shellSyntaxIn(text).join(",")}`);
  check("0b child-facing text carries no shell syntax", unsafe.length === 0, unsafe.join(" | ") || "no | & > < ; $( backtick or newline in the three texts");

  const workspace = realpathSync(join(import.meta.dirname, ".."));
  // Same temp session dir as `probe:pane`; the store/parent session are per run
  // so this probe can never read another parent's ledger.
  const sessionDir = "/tmp/sigma-h1/sessions";
  const runRoot = join("/tmp/sigma-h1", `probe-stalled-${randomUUID().slice(0, 8)}`);
  const parentSessionPath = join(runRoot, "parent.jsonl");
  mkdirSync(join(runRoot, "sessions"), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(parentSessionPath, "{}\n", "utf8");

  // The pane gate above is the only backend gate; if it passed, pane is what runs.

  // ── the observation buffers ────────────────────────────────────────────────
  const progressEvents: Array<{ at: number; phase: string; activityAt?: string; stalled: boolean; status: string }> = [];
  const stallReports: Array<{ at: number; idleSeconds: number; thresholdSeconds: number }> = [];
  const transitions: string[] = [];
  let lastSignature = "";
  let closedTabs: string[] = [];

  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: new StateStore(runRoot),
    runChild: runPaneChild,
    // §15 3f: the injection seam. Everything else is production code paths.
    stalledThresholdMs: budgetMs,
    stalledTickMs: TICK_MS,
    // P1 liveness gate (same wiring as `runtime/main.ts`): a *pane* child is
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

  log(`budget=${budgetMs}ms (production default ${DEFAULT_STALLED_THRESHOLD_MS}ms), tick=${TICK_MS}ms, backend=pane`);
  log(`state=${runRoot} sessions=${sessionDir}`);

  const spawned = manager.spawn(
    {
      role: "explorer",
      task: COUNT_TASK,
      title: "3f stalled 真实孩子取证（只报不杀）",
      timeoutSeconds: 420,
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
  const expectedLabels = ownTabLabels("explorer", taskId);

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
    const signature = [task.status, task.stalled === true, task.currentPhase ?? ""].join("|");
    if (signature !== lastSignature) {
      lastSignature = signature;
      const line = `status=${task.status} stalled=${task.stalled === true} phase=${JSON.stringify(entry?.phase ?? task.currentPhase ?? "")} lastActivityAt=${task.lastActivityAt ?? "none"}`;
      transitions.push(`[${mark()}] ${line}`);
      log(line);
    }
  }, 100);

  // Establish child activity before freezing. Footer motion and the internal
  // provider-delta heartbeat are independent channels; either one proves the
  // fixture reached its streaming turn. Requiring footer motion here would
  // recreate the thinking-only false positive this phase exists to remove.
  const livenessEvents = () => progressEvents.filter((event) => event.phase.startsWith(PANE_LIVENESS_PHASE)).length;
  const generationEvents = () => progressEvents.filter((event) => event.phase.startsWith(GENERATION_PHASE)).length;
  const producing = await waitFor(
    () => livenessEvents() >= 2 || generationEvents() >= 2,
    30_000,
    "footer motion or generation heartbeat observed",
  );
  check(
    "0c child reached a producing turn via footer or generation heartbeat",
    producing.ok,
    `${producing.detail} (footer events=${livenessEvents()}, generation events=${generationEvents()}) ${footerDiagnostic(paneId)}; ${generationDiagnostic(herdr, paneId)}`,
  );
  // Anti-false-green: if neither production signal worked, the marker is already
  // up *before* the freeze, and check 1 would "pass" on a 0ms SIGSTOP-to-raise.
  const stalledBeforeFreeze = task.stalled === true;
  check(
    "0d the healthy streaming child was not marked stalled before the freeze",
    !stalledBeforeFreeze,
    stalledBeforeFreeze
      ? `stalled was already true at SIGSTOP time (anchor ${task.lastActivityAt ?? "never"}) — this is the original false positive; neither footer nor generation heartbeat cured it`
      : "marker still clear at freeze time",
  );

  // The cure leg only means something if the child is STILL generating when we
  // freeze it. Measured 2026-09-13: `0c` passed at 6.6s and the child reported
  // `child done` at 7s, so SIGSTOP froze an already-settled child and check 2
  // failed for a reason that reads like a supervision bug but is a fixture one
  // (the counting target is a duration knob the model may not honour).
  const producingAt = () => Math.max(
    0,
    ...progressEvents
      .filter((event) => event.phase.startsWith(PANE_LIVENESS_PHASE) || event.phase.startsWith(GENERATION_PHASE))
      .map((event) => event.at),
  );
  const settledAtFreeze = transitions.some((line) => /child (done|unknown)/.test(line));
  const agentStatusAtFreeze = herdr.listAgents().find((agent) => agent.tab_id === ownTab?.tab_id)?.agent_status;
  const staleBy = Date.now() - producingAt();
  const fixtureValid = stillProducingAtFreeze({
    now: Date.now(),
    lastProducingAt: producingAt(),
    refreshMs: generationRefreshMs(),
    settled: settledAtFreeze,
    agentStatus: agentStatusAtFreeze,
  });
  const notObservable = fixtureValid ? "" : " NOT OBSERVABLE (fixture invalid, see 0e):";
  check(
    "0e the child is still generating at freeze time (cure leg is observable)",
    fixtureValid,
    `last producing signal ${(Math.round(staleBy / 100) / 10).toFixed(1)}s ago (freshness 3x${generationRefreshMs()}ms + 4s), settled=${settledAtFreeze}, herdr=${agentStatusAtFreeze ?? "none"}`
    + (fixtureValid ? "" : " — re-run the probe: the child ended its turn early, so nothing below this line is a supervision verdict"),
  );

  // ── 1. 标起来：freeze every measured signal together ───────────────────────
  const stoppedPid = task.pid;
  if (!stoppedPid) throw new Error("cannot inject SIGSTOP without the child pid");
  let stopped = false;
  let stoppedAt = 0;
  let cureEventStart = 0;
  let atStall!: {
    pid: number | undefined;
    status: string;
    phase: string | undefined;
    lastActivityAt: string | undefined;
    aborted: boolean | null;
    paneLive: boolean;
    agentStatus: string;
    transcript: ReturnType<typeof transcriptFacts>;
  };
  try {
    process.kill(stoppedPid, "SIGSTOP");
    stopped = true;
    stoppedAt = Date.now();
    log(`injected SIGSTOP into child pid ${stoppedPid}`);

    const raised = await waitFor(
      () => task.stalled === true,
      budgetMs + 2 * TICK_MS + 1_000,
      "stalled marker raised by the tick after SIGSTOP",
    );
    const boardEntry = manager.board().active.find((entry) => entry.taskId === taskId);
    const silenceSeconds = Math.round((Date.now() - Date.parse(task.lastActivityAt ?? task.createdAt)) / 1000);
    const raiseElapsedMs = Date.now() - stoppedAt;
    const earlySettle = task.status === "running"
      ? ""
      : ` — the frozen child settled unexpectedly (status=${task.status}; last transition: ${transitions[transitions.length - 1] ?? "none"})`;
    check(
      "1 a real SIGSTOP-frozen child is marked stalled within the injected budget",
      Boolean(raised.ok
        && fixtureValid
        && !stalledBeforeFreeze
        && raiseElapsedMs <= budgetMs + 2 * TICK_MS + 1_000
        && boardEntry
        && boardEntry.stalled === true
        && (boardEntry.stalledForSeconds ?? 0) >= budgetSeconds
        && boardEntry.status === "running"
        && /^stalled:/.test(boardEntry.phase ?? "")
        && stallReports.length === 1),
      (boardEntry
        ? `${notObservable} stalled=${boardEntry.stalled} for=${boardEntry.stalledForSeconds}s budget=${boardEntry.stalledAfterSeconds}s phase=${JSON.stringify(boardEntry.phase)} status=${boardEntry.status} reports=${stallReports.length} silence=${silenceSeconds}s SIGSTOP-to-raise=${raiseElapsedMs}ms ${raised.detail}`
        : `no board entry (${raised.detail})`) + earlySettle,
    );

    // Snapshot the child *as the verdict lands*: everything check 3 asserts later
    // is compared against this moment, not against a remembered idea.
    atStall = {
      pid: task.pid,
      status: task.status,
      phase: task.currentPhase,
      lastActivityAt: task.lastActivityAt,
      aborted: controller?.signal.aborted ?? null,
      paneLive: paneId ? herdr.isPaneLive(paneId) : false,
      agentStatus: herdr.listAgents().find((agent) => agent.tab_id === ownTab?.tab_id)?.agent_status ?? "none",
      transcript: transcriptFacts(sessionDir, sessionId, task.childSessionPath),
    };
    log(`at verdict: pid=${atStall.pid} status=${atStall.status} pane=${paneId} herdr=${atStall.agentStatus} aborted=${atStall.aborted}`);
    log(`at verdict: transcript=${atStall.transcript.recorded} exists=${atStall.transcript.exists} size=${atStall.transcript.recordedSize}B mtime=${atStall.transcript.recordedAgeSeconds}s ago users=${atStall.transcript.userMessages}`);

    // ── 1b. the verdict is not our own doing ─────────────────────────────────
    const needle = ["manager", ".", "refresh", "Stalled", "("].join("");
    const selfSource = readFileSync(new URL(import.meta.url), "utf8");
    const manualVerdicts = selfSource.split("\n").filter((line) => line.includes(needle) && !line.includes("needle")).length;
    check(
      "1b the SIGSTOP verdict came from the supervision tick alone",
      manualVerdicts === 0 && stopped && stallReports.length === 1 && fixtureValid,
      `${notObservable} SIGSTOP active=${stopped}, manual ${needle} calls in this file=${manualVerdicts}, tick interval=${TICK_MS}ms, one report per episode=${stallReports.length === 1}`,
    );
    cureEventStart = progressEvents.length;
  } finally {
    // Hard safety invariant: no exception, failed assertion, herdr wobble, or
    // missing board row may strand a stopped child in the user's tab.
    if (stopped) {
      try {
        process.kill(stoppedPid, "SIGCONT");
        log(`released SIGSTOP with SIGCONT for child pid ${stoppedPid}`);
      } catch (error: any) {
        log(`SIGCONT safety release failed for pid ${stoppedPid}: ${error?.message ?? error}`);
      }
      stopped = false;
    }
  }

  // ── 2. 落下去：resume the same turn, inject no prompt ──────────────────────
  const cured = await waitFor(() => task.stalled === false, 2_500, "stalled cleared within one pane tick after SIGCONT");
  const phasesAfterContinue = progressEvents.slice(cureEventStart).map((event) => event.phase);
  const mechanism = cureMechanism(atStall.lastActivityAt, task.lastActivityAt, phasesAfterContinue);
  const phaseAfterCure = task.currentPhase ?? "";
  const boardAfterCure = manager.board().active.find((entry) => entry.taskId === taskId);
  check(
    "2 SIGCONT activity clears it within one tick without stalled phase residue",
    Boolean(fixtureValid
      && cured.ok
      && task.stalled === false
      && task.status === "running"
      && !/^stalled:/.test(phaseAfterCure)
      && (boardAfterCure === undefined || boardAfterCure.stalled === false)),
    `${notObservable} ${cured.detail}; cure via ${mechanism}; phase=${JSON.stringify(phaseAfterCure)} lastActivityAt=${task.lastActivityAt ?? "none"}; post-SIGCONT phases=${phasesAfterContinue.join(" -> ") || "none"}`,
  );
  const afterCure = transcriptFacts(sessionDir, sessionId, task.childSessionPath);
  log(`after cure: transcript users=${atStall.transcript.userMessages} -> ${afterCure.userMessages}; mtime=${afterCure.recordedAgeSeconds}s ago`);

  // ── 3. 没动手 ──────────────────────────────────────────────────────────────
  const untouchedPid = task.pid === atStall.pid && pidAlive(task.pid);
  const neverAborted = atStall.aborted === false && (controller?.signal.aborted ?? true) === false;
  const stillLivePane = paneId ? herdr.isPaneLive(paneId) : false;
  const ownTabStillThere = Boolean(ownTab && herdr.listTabs().some((tab) => tab.tab_id === ownTab.tab_id));
  // Cure injects no prompt: SIGCONT resumes the exact same model turn.
  const promptDelta = afterCure.userMessages - atStall.transcript.userMessages;
  const extraPrompts = promptDelta;
  check(
    "3 nothing acted: running, same pid, abort never fired, child still alive",
    Boolean(untouchedPid
      && neverAborted
      && stillLivePane
      && ownTabStillThere
      && task.status === "running"
      && atStall.status === "running"
      && task.error === undefined
      && stallReports.length === 1
      && extraPrompts <= 0),
    [
      `status=${atStall.status}->${task.status}`,
      `pid ${atStall.pid}->${task.pid} unchanged=${untouchedPid} alive=${pidAlive(task.pid)}`,
      `abort fired=${controller?.signal.aborted ?? "no controller"}`,
      `pane ${paneId ?? "?"} live=${stillLivePane} tab there=${ownTabStillThere} herdr=${atStall.agentStatus}`,
      `transcript user messages +${promptDelta} (none sent for cure), extra=${extraPrompts}`,
      `error=${task.error ?? "none"}`,
    ].join(" "),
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
      ? `${progressEvents.length} progress events (footer=${livenessEvents()}, generation=${generationEvents()}), gaps ${gaps(progressEvents).join("/")}s; lastActivityAt=${task.lastActivityAt ?? "none"} (ms-precision ISO); stall noticed ${stallReports.length ? Math.round((stallReports[0].at - Date.parse(atStall.lastActivityAt ?? "")) / 1000) : -1}s after the anchor, tick=${TICK_MS}ms, budget=${budgetMs}ms; ${generationDiagnostic(herdr, paneId)}`
      : "no progress events reached the parent at all",
  );

  // ── 5. 收尾：由本探针结束，不是被 stalled 逻辑杀的 ─────────────────────────
  let endedBy: string;
  try {
    await manager.sendMessage(taskId, FOLLOW_UP_STOP);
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
  closedTabs = reclaimOwnTab(herdr, { role: "explorer", taskId, tabId: ownTab?.tab_id ?? "" });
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
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${mark()}`);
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
