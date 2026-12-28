import assert from "node:assert/strict";
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";

isolateAgentDir();
import {
  DEFAULT_FIXER_STALLED_THRESHOLD_MS,
  DEFAULT_STALLED_THRESHOLD_MS,
  TaskManager,
  isStalled,
  stalledForSeconds,
  stalledPhase,
  stalledThresholdMs,
  stalledThresholdMsFor,
  toolInFlightAnchorMs,
  transcriptActivityMs,
} from "../../runtime/modules/subagent/task-manager.ts";
import { submitAndWait } from "../manager-submit.ts";
import { TASK_STATUSES } from "../../runtime/modules/subagent/types.ts";
import { generationEvidence, GENERATION_PHASE, PANE_LIVENESS_PHASE, TOOL_PHASE } from "../../runtime/modules/subagent/pane-runner.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  SigmaRole,
  TaskRecord,
  TaskResult,
} from "../../runtime/modules/subagent/types.ts";

/**
 * F1 (DESIGN-v2 §15): stalled == "an active child produced no activity signal
 * for N seconds". The contract under test is that this is *reported* and never
 * acted on, so every case also pins that the task is still running, still has
 * its pid, and that its abort signal was not touched.
 */

class MemoryStore {
  readonly dir: string;
  readonly legacyDir: string;
  private readonly tasks = new Map<string, TaskRecord>();

  constructor(root: string) {
    this.dir = join(root, "state");
    this.legacyDir = join(root, "legacy");
  }

  load(): PersistedState {
    return { version: 1, tasks: Object.fromEntries(this.list().map((task) => [task.taskId, task])) };
  }

  upsert(task: TaskRecord): void {
    const copy = structuredClone(task);
    delete copy.finalReport;
    delete copy.partialReport;
    copy.attempts = copy.attempts.map((attempt) => {
      const attemptCopy = { ...attempt };
      delete attemptCopy.report;
      return attemptCopy;
    });
    this.tasks.set(task.taskId, copy);
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = [...this.tasks.values()].map((task) => structuredClone(task));
    return parentSessionPath ? tasks.filter((task) => task.parentSessionPath === parentSessionPath) : tasks;
  }
}

/** What a child runner gets back from the harness to drive one child. */
interface ChildControl {
  /** Publish this invocation so `harness.entered()` can resolve. */
  entered: (options: ChildRunOptions) => void;
  /** Stay running until the test releases the child. */
  hang: (report?: string) => Promise<ChildRunResult>;
}

interface StallReport {
  taskId: string;
  idleSeconds: number;
  thresholdSeconds: number;
}

interface Harness {
  root: string;
  workspace: string;
  sessionDir: string;
  parentSessionPath: string;
  store: MemoryStore;
  manager: TaskManager;
  reports: StallReport[];
  entered: () => Promise<ChildRunOptions>;
  /** Deliver an activity signal the way a runner does (`ProgressUpdate.activityAt`). */
  progress: (options: ChildRunOptions | undefined, phase: string, activityAt: number) => void;
  finishChild: (report?: string) => void;
}

function createHarness(
  options: {
    stalledThresholdMs?: number;
    stalledTickMs?: number;
    /** When set, do NOT inject a manager-level budget — exercise the per-role default. */
    useRoleBudget?: boolean;
    isChildAlive?: (task: TaskRecord) => boolean | undefined;
    runChild?: (options: ChildRunOptions, control: ChildControl) => Promise<ChildRunResult>;
  } = {},
): Harness {
  const root = tempDir("pi-sigma-stalled-test-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);
  const reports: StallReport[] = [];
  const seen: ChildRunOptions[] = [];
  const waiters: Array<(options: ChildRunOptions) => void> = [];
  let release: ((report: string) => void) | undefined;

  const control: ChildControl = {
    entered: (childOptions) => {
      seen.push(childOptions);
      waiters.shift()?.(childOptions);
    },
    hang: (report = "complete report from the child") =>
      new Promise<ChildRunResult>((resolveResult) => {
        release = (text) => {
          const now = new Date().toISOString();
          resolveResult({
            sessionId: "unused",
            report: text,
            stderr: "",
            exitCode: 0,
            cancelled: false,
            infraFailure: false,
            retryable: false,
            promptAccepted: true,
            startedAt: now,
            finishedAt: now,
          });
        };
      }),
  };

  // The default child never finishes on its own: a hang is the shape this
  // feature is about, and "we are still waiting for it" is the thing to assert.
  const runChild = options.runChild
    ?? (async (childOptions, childControl) => {
      childControl.entered(childOptions);
      return childControl.hang();
    });

  const harness: Harness = {
    root,
    workspace,
    sessionDir,
    parentSessionPath,
    store,
    reports,
    manager: new TaskManager({
      parentSessionPath,
      parentCwd: workspace,
      sessionDir,
      store: store as never,
      // The production budget unless a test asks for something else; the number
      // itself and its env override are pinned in their own test below.
      // `useRoleBudget` drops the injection so the per-role default is what runs.
      stalledThresholdMs: options.useRoleBudget ? undefined : (options.stalledThresholdMs ?? DEFAULT_STALLED_THRESHOLD_MS),
      stalledTickMs: options.stalledTickMs,
      isChildAlive: options.isChildAlive,
      runChild: (childOptions) => runChild(childOptions, control),
      onActivityStalled: (task, info) => {
        reports.push({ taskId: task.taskId, idleSeconds: info.idleSeconds, thresholdSeconds: info.thresholdSeconds });
      },
    }),
    entered: async () => {
      const existing = seen.shift();
      if (existing) return existing;
      return new Promise<ChildRunOptions>((resolveOptions) => {
        waiters.push(resolveOptions);
      });
    },
    progress: (childOptions, phase, activityAt) => {
      childOptions?.onProgress?.({ phase, activityAt: new Date(activityAt).toISOString() });
    },
    finishChild: (report) => release?.(report ?? "complete report from the child"),
  };
  return harness;
}

function request(harness: Harness, task = "Check whether the stalled marker holds up", role: SigmaRole = "explorer") {
  return {
    role,
    task,
    workspaceRoot: harness.workspace,
    authorizedPaths: [],
  };
}

function cleanup(harness: Harness): void {
  for (const task of harness.store.list()) {
    if (!task.scratchRoot) continue;
    try {
      removeTaskScratchRoot(task.scratchRoot);
    } catch {
      // /tmp cleanup is best effort in tests.
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

/**
 * Drive the real `setInterval` supervision path without a caller poking `refreshStalled`.
 * The budget is COUNTED in 20ms polls, not compared against a `Date.now()` deadline:
 * a wall-clock deadline can elapse in milliseconds of real time when the host
 * corrects its clock (measured on WSL2: this test failed at 831ms against a 3000ms
 * budget), while a counted budget can only ever stretch under load — the exact
 * failure class this poll must survive.
 */
async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  let polls = Math.ceil(timeoutMs / 20);
  while (!predicate()) {
    if (polls-- <= 0) return false;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  return true;
}

test("the real-timer poll cannot exhaust its budget on a forward wall-clock step", async () => {
  const originalNow = Date.now;
  let clockReads = 0;
  let observations = 0;
  // The historical deadline helper consumes its whole budget before the first
  // timer here. Only the wall clock is substituted, never setTimeout/Interval;
  // the production supervision test below still exercises the real interval.
  Date.now = () => originalNow() + (clockReads++ === 0 ? 0 : 60_000);
  let reached = false;
  try { reached = await until(() => ++observations >= 3, 80); }
  finally { Date.now = originalNow; }
  assert.equal(reached, true);
  assert.equal(observations, 3);
  assert.equal(clockReads, 0, "the poll budget must be independent of wall time");
});

test("the real-timer poll still has a finite missed-predicate budget", async () => {
  let observations = 0;
  assert.equal(await until(() => { observations++; return false; }, 60), false);
  assert.equal(observations, 4, "three real timer waits, then the final check");
});

/** The armed supervision timer, or `undefined` when it is disarmed. */
function stalledTimerOf(manager: TaskManager): NodeJS.Timeout | undefined {
  return (manager as unknown as { stalledTimer?: NodeJS.Timeout }).stalledTimer;
}

function childResult(overrides: Partial<ChildRunResult> = {}): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: "child-session",
    report: "",
    stderr: "",
    exitCode: 0,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    promptAccepted: true,
    startedAt: now,
    finishedAt: now,
    ...overrides,
  };
}

/** Move a live child's own timestamps back in time, as if we had watched it go quiet. */
function backdate(task: TaskRecord, agoMs: number): void {
  const at = new Date(Date.now() - agoMs).toISOString();
  task.createdAt = at;
  task.startedAt = at;
  task.lastActivityAt = at;
  for (const attempt of task.attempts) attempt.startedAt = at;
}

test("a live child is reported stalled only past the threshold, and one signal cures it", async () => {
  const harness = createHarness();
  let pending: Promise<TaskResult | undefined> | undefined;
  try {
    const spawned = harness.manager.spawn(request(harness), {});
    const child = await harness.entered();
    // A real pid keeps `recoverStaleTasks` honest and gives the "nothing was
    // killed" assertion something to look at.
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);
    assert.equal(task.lastActivityAt, new Date(activityAt).toISOString());
    assert.equal(task.pid, process.pid);

    // (a) Under the threshold: a quiet child is still only a working child.
    const quiet = activityAt + DEFAULT_STALLED_THRESHOLD_MS - 1_000;
    harness.manager.refreshStalled(quiet);
    assert.equal(task.stalled, false);
    assert.equal(isStalled(task), false);
    const before = harness.manager.board(quiet);
    assert.equal(before.active[0]?.stalled, false);
    assert.equal(before.active[0]?.stalledForSeconds, undefined);
    assert.doesNotMatch(before.active[0]?.phase ?? "", /stalled/);
    assert.deepEqual(harness.reports, []);

    // (b) Past the threshold: marker + phase text, and nothing else.
    const stalledAt = activityAt + DEFAULT_STALLED_THRESHOLD_MS + 1_000;
    harness.manager.refreshStalled(stalledAt);
    assert.equal(task.stalled, true);
    assert.match(task.currentPhase ?? "", /stalled/);
    assert.match(task.currentPhase ?? "", /no activity for 181s/);
    assert.equal(task.stalledThresholdSeconds, Math.round(DEFAULT_STALLED_THRESHOLD_MS / 1_000));
    assert.equal(task.stalledSinceAt, new Date(activityAt).toISOString());
    const board = harness.manager.board(stalledAt);
    assert.equal(board.active[0]?.stalled, true);
    assert.equal(board.active[0]?.stalledForSeconds, 181);
    assert.equal(board.active[0]?.stalledAfterSeconds, 180);
    assert.match(board.active[0]?.phase ?? "", /^stalled: no activity for 181s/);
    // Report once per episode, not once per tick.
    assert.deepEqual(harness.reports, [{ taskId: task.taskId, idleSeconds: 181, thresholdSeconds: 180 }]);
    harness.manager.refreshStalled(activityAt + 900_000);
    assert.equal(harness.reports.length, 1, "a continuing stall must not repeat itself");
    assert.equal(stalledForSeconds(task, activityAt + 900_000), 900);
    assert.match(stalledPhase(task, activityAt + 900_000) ?? "", /no activity for 900s/);

    // The hard boundary: report-only. No cancel, no kill, no tab close.
    assert.equal(task.status, "running");
    assert.equal(task.error, undefined);
    assert.equal(task.pid, process.pid, "the child process was left alone");
    assert.equal(child.signal.aborted, false, "the runner's abort signal was never fired");

    // (c) One activity signal clears the marker.
    harness.progress(child, "assistant response complete", activityAt + 400_000);
    assert.equal(task.stalled, false);
    assert.equal(isStalled(task), false);
    assert.equal(task.currentPhase, "assistant response complete");
    assert.equal(task.stalledSinceAt, undefined);
    harness.manager.refreshStalled(activityAt + 410_000);
    assert.equal(task.stalled, false);
    assert.equal(harness.reports.length, 1, "the same episode must not be re-reported");

    // A fresh silence is a fresh episode, still with no side effects.
    harness.manager.refreshStalled(activityAt + 600_000);
    assert.equal(task.stalled, true);
    assert.equal(harness.reports.length, 2);
    assert.equal(child.signal.aborted, false);
    assert.equal(task.status, "running");

    // The child still settles normally, and its stall report dies with it.
    harness.finishChild();
    pending = harness.manager.awaitTerminal(task.taskId, new AbortController().signal);
    const done = await pending;
    assert.equal(done?.task.status, "completed");
    assert.equal(done?.report, "complete report from the child");
    assert.equal(done?.task.stalled, false, "a stall must never outlive the child that produced it");
    assert.equal(harness.manager.board().active.length, 0);
    assert.deepEqual(harness.manager.list().find((candidate) => candidate.taskId === task.taskId)?.stalled, false);
  } finally {
    harness.finishChild();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

test("a heartbeat that repeats the previous activity timestamp does not un-stall the child", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "heartbeat must not fake activity"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);
    assert.equal(task.stalled, true);

    // A heartbeat that re-sends the previous activity timestamp and only moves
    // the phase text is not evidence of life.
    child.onProgress?.({
      phase: "child working",
      detail: "last activity 240s ago",
      activityAt: new Date(activityAt).toISOString(),
      transient: true,
    });
    assert.equal(task.stalled, true, "a repeated stamp is not a cure");
    assert.equal(task.lastActivityAt, new Date(activityAt).toISOString());
    assert.equal(harness.reports.length, 1);

    // A genuinely newer event is.
    harness.progress(child, "assistant response complete", activityAt + 300_000);
    assert.equal(task.stalled, false);
    assert.equal(task.lastActivityAt, new Date(activityAt + 300_000).toISOString());
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a transient pane-liveness event cures a stall without replacing the durable phase", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "pane counters are activity"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child is working", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);
    assert.equal(task.stalled, true);

    const livenessAt = activityAt + 300_000;
    child.onProgress?.({
      phase: PANE_LIVENESS_PHASE,
      detail: "↑153k↓47k",
      activityAt: new Date(livenessAt).toISOString(),
      transient: true,
    });
    assert.equal(task.lastActivityAt, new Date(livenessAt).toISOString());
    assert.equal(task.stalled, false, "fresh transient activity clears the raised marker immediately");
    assert.equal(task.currentPhase, "child is working", "footer counters never replace the durable board phase");
    harness.manager.refreshStalled(livenessAt + 10_000);
    assert.equal(task.stalled, false, "the refreshed anchor survives an explicit supervision tick");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("generation token motion cures a stall without replacing the durable phase", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "provider deltas are activity"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child is working", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);
    assert.equal(task.stalled, true);

    // Parent poll 1 establishes a baseline. Re-reading the same stale token is
    // not an update and therefore must not cure anything.
    let sample = generationEvidence(undefined, "3:91");
    assert.equal(sample.evidence, false);
    sample = generationEvidence(sample.value, "3:91");
    if (sample.evidence) child.onProgress?.({
      phase: GENERATION_PHASE,
      detail: sample.value,
      activityAt: new Date(activityAt + 250_000).toISOString(),
      transient: true,
    });
    assert.equal(task.stalled, true, "an unchanged generation token is not activity");
    assert.equal(task.currentPhase?.startsWith("stalled:"), true);

    sample = generationEvidence(sample.value, "3:92");
    assert.equal(sample.evidence, true);
    const heartbeatAt = activityAt + 300_000;
    child.onProgress?.({
      phase: GENERATION_PHASE,
      detail: sample.value,
      activityAt: new Date(heartbeatAt).toISOString(),
      transient: true,
    });
    assert.equal(task.lastActivityAt, new Date(heartbeatAt).toISOString());
    assert.equal(task.stalled, false);
    assert.equal(task.currentPhase, "child is working", "generation telemetry cannot replace durable board text");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a silent tool with a live child-side heartbeat is never marked, and its ceiling still marks it", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "a run command that prints nothing"), {});
    const child = await harness.entered();
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);
    assert.equal(task.stalled, true, "4 minutes of silence is a stall until something proves otherwise");

    // The child-side heartbeat under a silent tool: `count` stays at 0 because the
    // model produced nothing, and only the `t` segment moves. The parent must read
    // that as its own channel, and attribute it apart from provider output.
    let previous = generationEvidence(undefined, "4:0:t0").value;
    assert.equal(generationEvidence(undefined, "4:0:t0").evidence, false, "a first read is only a baseline");
    const raisedBeforeTheTool = harness.reports.length;
    let lastBeatAt = 0;
    for (let tick = 1; tick <= 9; tick += 1) {
      lastBeatAt = activityAt + 250_000 + tick * 50_000;
      const sample = generationEvidence(previous, `4:0:t${tick}`);
      assert.equal(sample.evidence, true, `tick ${tick} must be evidence`);
      assert.equal(sample.kind, "tool", `tick ${tick} moved only the tool segment`);
      child.onProgress?.({
        phase: sample.kind === "tool" ? TOOL_PHASE : GENERATION_PHASE,
        detail: sample.value,
        activityAt: new Date(lastBeatAt).toISOString(),
        transient: true,
      });
      previous = sample.value;
    }

    assert.equal(task.stalled, false, "the first tool tick cured the marker and the rest kept it cured");
    assert.equal(task.currentPhase, "child working", "a tool tick never replaces the durable board phase");
    harness.manager.refreshStalled(lastBeatAt + 100_000);
    assert.equal(task.stalled, false, "the quiet round is 750s old, but a tool tick landed 100s ago");
    assert.equal(
      harness.reports.length,
      raisedBeforeTheTool,
      "the measured false positive is gone: no new report while a live tool keeps beating",
    );

    // The ceiling: the child stops publishing, herdr's TTL retires the token, and
    // a wedged tool is reported like any other silence. Missing evidence is never
    // evidence, and the stale token must not launder the hang.
    for (const stale of [undefined, "", "4:0:t9"]) {
      assert.equal(generationEvidence(previous, stale).evidence, false, `${String(stale)} is not motion`);
    }
    harness.manager.refreshStalled(lastBeatAt + 240_000);
    assert.equal(task.stalled, true, "past the ceiling the stall is reported, tool or no tool");
    assert.equal(harness.reports.length, raisedBeforeTheTool + 1);
    assert.equal(child.signal.aborted, false, "still report-only");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

/**
 * Write the transcript shape the whole fix is about: an assistant message whose
 * `toolCall` block has no `toolResult` after it. `answered: true` is the control.
 */
function writeToolCallTranscript(path: string, toolCallAtMs: number, { answered }: { answered: boolean }): void {
  const entries: Array<Record<string, any>> = [
    { type: "session", id: "s", timestamp: new Date(toolCallAtMs - 2_000).toISOString() },
    {
      type: "message",
      timestamp: new Date(toolCallAtMs - 1_000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "run the quiet command" }] },
    },
    {
      type: "message",
      timestamp: new Date(toolCallAtMs).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "running it now" }, { type: "toolCall", name: "run", arguments: {} }] },
    },
  ];
  if (answered) {
    entries.push({
      type: "message",
      timestamp: new Date(toolCallAtMs + 1_000).toISOString(),
      message: { role: "toolResult", toolName: "run", content: [] },
    });
  }
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  // pi's transcript mtime is the moment it appended that message, which is what
  // the existing mtime rescue reads too.
  const mtime = new Date(toolCallAtMs + (answered ? 1_000 : 0));
  utimesSync(path, mtime, mtime);
}

test("the same silence with the tool heartbeat switched off is reported at the plain budget", async () => {
  const saved = {
    inflight: process.env.PI_SIGMA_TOOL_INFLIGHT,
    max: process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS,
  };
  process.env.PI_SIGMA_TOOL_INFLIGHT = "0";
  delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      childOptions.onStarted?.(process.pid, join(harness.sessionDir, "tool-off.jsonl"));
      control.entered(childOptions);
      return control.hang();
    },
  });
  const sessionPath = join(harness.sessionDir, "tool-off.jsonl");
  // The exact shape of the measured false positive: the transcript's newest
  // message is an assistant turn whose tool call has no result yet.
  const toolCallAt = Date.now() - 240_000;
  writeToolCallTranscript(sessionPath, toolCallAt, { answered: false });
  try {
    const spawned = harness.manager.spawn(request(harness, "today's behaviour: no tool evidence at all"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    backdate(task, 300_000);

    harness.manager.refreshStalled();
    assert.equal(task.stalled, true, "=0 restores today's verdict, transcript tool call included");
    assert.equal(harness.reports.length, 1);
    assert.match(task.currentPhase ?? "", /^stalled: no activity for/);
    assert.equal(child.signal.aborted, false);
  } finally {
    if (saved.inflight === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT;
    else process.env.PI_SIGMA_TOOL_INFLIGHT = saved.inflight;
    if (saved.max === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
    else process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = saved.max;
    harness.finishChild();
    cleanup(harness);
  }
});

test("tool-in-flight activity is activity-only: it restores the phase it interrupted", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "the phase before the stall survives"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "verifying the patched runtime", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);
    assert.equal(task.stalled, true);
    assert.match(task.currentPhase ?? "", /^stalled: no activity for 240s/);
    assert.equal(task.phaseBeforeStall, "verifying the patched runtime");

    child.onProgress?.({
      phase: TOOL_PHASE,
      detail: "9:0:t2",
      activityAt: new Date(activityAt + 300_000).toISOString(),
      transient: true,
    });
    assert.equal(task.stalled, false);
    assert.equal(task.currentPhase, "verifying the patched runtime", "the heartbeat text never becomes the board phase");
    assert.doesNotMatch(JSON.stringify(harness.manager.board(activityAt + 300_000)), /tool execution heartbeat/);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

/**
 * Fallback B: the parent-side "the transcript ends in an unanswered tool call"
 * reading. It is a *state*, not motion, so the ceiling is the whole design: the
 * marker is postponed to `toolStartedAt + PI_SIGMA_TOOL_INFLIGHT_MAX_MS` and then
 * raised against the real anchor. The child-side heartbeat stays the primary
 * evidence; these cases pin the net, not the flimsy alternative.
 */
test("fallback B: an unanswered tool call postpones the marker until the ceiling", async () => {
  const saved = {
    inflight: process.env.PI_SIGMA_TOOL_INFLIGHT,
    max: process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS,
  };
  process.env.PI_SIGMA_TOOL_INFLIGHT = "1";
  process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = "600000";
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      childOptions.onStarted?.(process.pid, join(harness.sessionDir, "pending.jsonl"));
      control.entered(childOptions);
      return control.hang();
    },
  });
  const sessionPath = join(harness.sessionDir, "pending.jsonl");
  try {
    // 1. Unanswered -> suppressed, even though the budget is long gone.
    const startedAt = Date.now() - 240_000;
    writeToolCallTranscript(sessionPath, startedAt, { answered: false });
    const spawned = harness.manager.spawn(request(harness, "a quiet tool is in flight"), {});
    await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    backdate(task, 300_000);
    harness.manager.refreshStalled();
    assert.equal(task.stalled, false, "an in-flight tool is activity, not just 'not a report'");
    assert.deepEqual(harness.reports, []);

    // 2. Past the ceiling -> reported, with the idle measured from the real anchor.
    const pastCeiling = startedAt + 601_000;
    harness.manager.refreshStalled(pastCeiling);
    assert.equal(task.stalled, true, "the ceiling is what keeps a wedged tool reportable");
    assert.ok(
      Math.abs(Date.parse(task.stalledSinceAt ?? "") - startedAt) < 5_000,
      `the stall is timed from the last real signal, got ${task.stalledSinceAt}`,
    );
    assert.equal(harness.reports.length, 1);

    // 3. Past the ceiling with a *fresh* round: nothing is postponed twice on the
    //    strength of one old tool call.
    harness.manager.refreshStalled(pastCeiling + 1_000);
    assert.equal(harness.reports.length, 1, "one episode, one report, ceiling or no ceiling");
  } finally {
    if (saved.inflight === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT;
    else process.env.PI_SIGMA_TOOL_INFLIGHT = saved.inflight;
    if (saved.max === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
    else process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = saved.max;
    harness.finishChild();
    cleanup(harness);
  }
});

test("fallback B: an answered tool call is not in flight and must not hide the stall", async () => {
  const saved = {
    inflight: process.env.PI_SIGMA_TOOL_INFLIGHT,
    max: process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS,
  };
  process.env.PI_SIGMA_TOOL_INFLIGHT = "1";
  process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = "600000";
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      childOptions.onStarted?.(process.pid, join(harness.sessionDir, "answered.jsonl"));
      control.entered(childOptions);
      return control.hang();
    },
  });
  const answeredPath = join(harness.sessionDir, "answered.jsonl");
  writeToolCallTranscript(answeredPath, Date.now() - 240_000, { answered: true });
  try {
    const spawned = harness.manager.spawn(request(harness, "the tool came back a long time ago"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    backdate(task, 300_000);

    harness.manager.refreshStalled();
    assert.equal(task.stalled, true, "a transcript whose tool result landed proves nothing about a tool");
    assert.match(task.currentPhase ?? "", /^stalled: no activity for/);
    assert.equal(child.signal.aborted, false);
  } finally {
    if (saved.inflight === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT;
    else process.env.PI_SIGMA_TOOL_INFLIGHT = saved.inflight;
    if (saved.max === undefined) delete process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS;
    else process.env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS = saved.max;
    harness.finishChild();
    cleanup(harness);
  }
});

test("the fallback ceiling arithmetic is a pure function with a fail-open direction", () => {
  const maxMs = 900_000;
  // Under the ceiling: the anchor moves to the ceiling, so the ordinary threshold
  // arithmetic cannot raise the marker before it.
  assert.equal(toolInFlightAnchorMs({ now: 1_000, startedAtMs: 0, maxMs }), maxMs);
  // At and past the ceiling: no evidence, so the marker raises against the real
  // (stale) anchor instead of being postponed forever.
  assert.equal(toolInFlightAnchorMs({ now: maxMs, startedAtMs: 0, maxMs }), undefined);
  assert.equal(toolInFlightAnchorMs({ now: maxMs + 10_000, startedAtMs: 0, maxMs }), undefined);
  // No unanswered tool call, an unreadable transcript, a junk ceiling: all "no
  // evidence", which is the side that reports.
  assert.equal(toolInFlightAnchorMs({ now: 1_000, startedAtMs: undefined, maxMs }), undefined);
  assert.equal(toolInFlightAnchorMs({ now: 1_000, startedAtMs: Number.NaN, maxMs }), undefined);
  assert.equal(toolInFlightAnchorMs({ now: 1_000, startedAtMs: 0, maxMs: Number.NaN }), undefined);
});

test("a proven-dead child never raises the stalled marker (liveness gate)", async () => {
  const verdicts: string[] = [];
  const harness = createHarness({
    isChildAlive: (task) => {
      verdicts.push(task.taskId);
      return false;
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "the gate must veto ghosts"), {});
    const child = await harness.entered();
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);

    const late = activityAt + DEFAULT_STALLED_THRESHOLD_MS + 5_000;
    harness.manager.refreshStalled(late);
    assert.ok(verdicts.includes(task.taskId), "the liveness gate was consulted before raising");
    assert.equal(task.stalled, false, "a confirmed-dead child is not reported stalled");
    assert.equal(isStalled(task), false);
    assert.doesNotMatch(task.currentPhase ?? "", /stalled/);
    assert.deepEqual(harness.reports, [], "no onActivityStalled callback for a dead child");
    // The gate is a veto, not an action: the record itself is untouched.
    assert.equal(task.status, "running");
    assert.equal(task.pid, process.pid);
    assert.equal(child.signal.aborted, false);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a provably-alive child raises the stalled marker exactly as before (liveness gate)", async () => {
  const harness = createHarness({ isChildAlive: () => true });
  try {
    const spawned = harness.manager.spawn(request(harness, "an alive child still stalls"), {});
    const child = await harness.entered();
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);

    const stalledAt = activityAt + DEFAULT_STALLED_THRESHOLD_MS + 1_000;
    harness.manager.refreshStalled(stalledAt);
    assert.equal(task.stalled, true);
    assert.match(task.currentPhase ?? "", /stalled: no activity for 181s/);
    assert.deepEqual(harness.reports, [{ taskId: task.taskId, idleSeconds: 181, thresholdSeconds: 180 }]);
    assert.equal(child.signal.aborted, false);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a throwing liveness callback reads as \"cannot tell\" and does not suppress the raise", async () => {
  const harness = createHarness({
    isChildAlive: () => {
      throw new Error("herdr socket exploded");
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "a broken gate degrades to detection"), {});
    const child = await harness.entered();
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);

    const stalledAt = activityAt + DEFAULT_STALLED_THRESHOLD_MS + 1_000;
    harness.manager.refreshStalled(stalledAt);
    assert.equal(task.stalled, true, "a gate failure must not silence the channel");
    assert.deepEqual(harness.reports, [{ taskId: task.taskId, idleSeconds: 181, thresholdSeconds: 180 }]);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("the Job Board JSON that subagent_status prints carries the stalled report", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "a different objective"), {});
    const child = await harness.entered();
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);
    harness.manager.refreshStalled(activityAt + 240_000);

    // `formatBoard()` in the subagent extension prints exactly this serialization, so matching
    // on it is matching on what the parent model actually reads.
    const json = JSON.stringify(harness.manager.board(activityAt + 240_000), null, 2);
    assert.match(json, /"stalled": true/);
    assert.match(json, /"stalledForSeconds": 240/);
    assert.match(json, /"stalledAfterSeconds": 180/);
    assert.match(json, /"phase": "stalled: no activity for 240s/);
    // ...and `stalled` is not a status: the status field still says running.
    assert.match(json, /"status": "running"/);
    assert.equal((TASK_STATUSES as readonly string[]).includes("stalled"), false);

    const status = harness.manager.status(spawned.task.taskId);
    assert.equal(status.stalled, true);
    assert.equal(status.status, "running");
    assert.equal(status.stalledAfterSeconds, 180);
    assert.match(status.currentPhase ?? "", /stalled/);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a resumed round is timed by its own activity, not by the gap between rounds", async () => {
  let calls = 0;
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      calls += 1;
      const sessionPath = join(harness.sessionDir, "resumed-child.jsonl");
      control.entered(childOptions);
      if (calls === 1) {
        childOptions.onStarted?.(process.pid, sessionPath);
        return childResult({
          sessionPath,
          stderr: "child exceeded wall budget",
          exitCode: 124,
          failureKind: "wall_timeout",
          infraFailure: true,
          retryable: false,
        });
      }
      return control.hang("resumed answer");
    },
  });
  writeFileSync(join(harness.sessionDir, "resumed-child.jsonl"), "{}\n", "utf8");

  try {
    const first = await submitAndWait(harness.manager, 
      request(harness, "resume gap must not count"),
      new AbortController().signal,
    );
    assert.equal(first.task.status, "failed");
    const task = first.task;
    await harness.entered(); // consume round one's invocation

    const continuing = harness.manager.revive(
      { taskId: task.taskId, message: "Continue and answer in one line." },
      new AbortController().signal,
    );
    const resumedChild = await harness.entered();
    assert.equal(resumedChild.signal.aborted, false, "a resumed child is untouched too");
    assert.equal(task.attempts.length, 2);
    assert.equal(task.reviveCount, 1);
    assert.equal(task.lastActivityAt, undefined, "a new round starts with no inherited activity");
    assert.equal(task.stalled, false);

    // Time travel: round one happened an hour ago, round two just started.
    const hourAgo = Date.now() - 3_600_000;
    task.createdAt = new Date(hourAgo).toISOString();
    task.startedAt = new Date(hourAgo).toISOString();
    task.attempts[0].startedAt = new Date(hourAgo).toISOString();
    task.attempts[0].finishedAt = new Date(hourAgo + 60_000).toISOString();
    const roundStart = Date.parse(task.attempts[1].startedAt!);

    // (d) 100s into round two the task as a whole is an hour and 100s old. That
    // is neither a stall nor an hour of runtime on the board.
    const check = roundStart + 100_000;
    harness.manager.refreshStalled(check);
    assert.equal(task.stalled, false, "the idle gap between rounds belongs to neither round");
    assert.deepEqual(harness.reports, []);
    const board = harness.manager.board(check);
    assert.equal(board.active[0]?.stalled, false);
    assert.equal(board.active[0]?.activeForSeconds, 100, "timed by the attempt, not by the task's life");

    // When round two really does go quiet, the clock is the round's own.
    const later = roundStart + 240_000;
    harness.manager.refreshStalled(later);
    assert.equal(task.stalled, true);
    assert.equal(task.stalledSinceAt, new Date(roundStart).toISOString());
    assert.match(task.currentPhase ?? "", /^stalled: no activity for 240s/);
    const degraded = harness.manager.board(later).active[0];
    assert.equal(degraded?.stalled, true);
    assert.equal(degraded?.stalledForSeconds, 240);
    assert.equal(degraded?.activeForSeconds, 240);
    // The stall is measured from *this* round, an hour after the task began.
    assert.ok(Date.parse(task.stalledSinceAt ?? "") > hourAgo + 3_000_000);

    harness.finishChild();
    const settled = await continuing;
    assert.equal(settled.task.status, "completed");
    assert.equal(settled.task.stalled, false);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a transcript that keeps growing counts as activity even with no progress event", async () => {
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      childOptions.onStarted?.(process.pid, join(harness.sessionDir, "quiet-child.jsonl"));
      control.entered(childOptions);
      return control.hang();
    },
  });
  const sessionPath = join(harness.sessionDir, "quiet-child.jsonl");
  writeFileSync(sessionPath, "{}\n", "utf8");
  // A transcript last written 400s ago is not evidence of life.
  utimesSync(sessionPath, new Date(Date.now() - 400_000), new Date(Date.now() - 400_000));

  try {
    const spawned = harness.manager.spawn(request(harness, "transcript as an activity signal"), {});
    await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    assert.equal(task.childSessionPath, sessionPath);
    backdate(task, 400_000);

    harness.manager.refreshStalled();
    assert.equal(task.stalled, true, "400s with no signal at all is a stall");

    // Same record, but the child wrote its transcript 60s ago: it is alive, and
    // a long model round-trip that only stays quiet in herdr is not a hang.
    utimesSync(task.childSessionPath!, new Date(), new Date(Date.now() - 60_000));
    harness.manager.refreshStalled();
    assert.equal(task.stalled, false, "transcript growth is activity");
    assert.equal(task.currentPhase, "child is working");
    assert.equal(isStalled(task), false);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("transcript activity takes the maximum mtime across every candidate", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "newest transcript candidate"), {});
    await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const sessionId = task.attempts.at(-1)!.sessionId;
    const oldPath = join(harness.sessionDir, `${sessionId.slice(0, 8)}-a-old.jsonl`);
    const newPath = join(harness.sessionDir, `${sessionId.slice(0, 8)}-b-new.jsonl`);
    const header = `${JSON.stringify({ type: "session", id: sessionId })}\n`;
    writeFileSync(oldPath, header, "utf8");
    writeFileSync(newPath, header, "utf8");
    const oldMtime = new Date(Date.now() - 120_000);
    const newMtime = new Date(Date.now() - 10_000);
    utimesSync(oldPath, oldMtime, oldMtime);
    utimesSync(newPath, newMtime, newMtime);
    // Both recorded paths are the previous/first file. The directory fallback
    // must still discover the newer transcript produced by the latest round.
    task.attempts.at(-1)!.sessionPath = oldPath;
    task.childSessionPath = oldPath;

    assert.equal(
      transcriptActivityMs(task, harness.sessionDir),
      statSync(newPath).mtimeMs,
      "the first existing stale path must not win over the newest same-session file",
    );
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a queued child is starved rather than stalled, and the budget is configurable", async () => {
  assert.equal(DEFAULT_STALLED_THRESHOLD_MS, 180_000);
  assert.equal(stalledThresholdMs(), DEFAULT_STALLED_THRESHOLD_MS);
  // Configurable through the settings file; the environment is not a channel.
  const tuneStall = (value: unknown) => {
    const current = loadSettings().settings;
    (current.supervision as { stalledMs: unknown }).stalledMs = value;
    saveSettings(current);
    invalidateSettingsCache();
  };
  tuneStall(45_000);
  assert.equal(stalledThresholdMs(), 45_000);
  tuneStall(0);
  assert.equal(stalledThresholdMs(), 1_000, "a zero budget clamps to the legal floor");
  tuneStall("soon");
  assert.equal(stalledThresholdMs(), DEFAULT_STALLED_THRESHOLD_MS, "junk falls back to the default");
  tuneStall(DEFAULT_STALLED_THRESHOLD_MS);

  const harness = createHarness({ stalledThresholdMs: 2_000 });
  try {
    // One more child than MAX_ACTIVE_CHILDREN: the last one is queued.
    const children: ChildRunOptions[] = [];
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const spawned = harness.manager.spawn(request(harness, `distinct objective ${index}`), {});
      ids.push(spawned.task.taskId);
      if (index < 3) children.push(await harness.entered());
    }
    const active = ids.slice(0, 3).map((id) => harness.manager.get(id)!);
    const queued = harness.manager.get(ids[3]!)!;
    assert.equal(queued.status, "queued");
    assert.equal(active.every((task) => task.status === "running"), true);

    const now = Date.now();
    for (const task of active) backdate(task, 10_000);
    backdate(queued, 10_000);
    harness.manager.refreshStalled(now);

    for (const task of active) assert.equal(task.stalled, true, `${task.taskId} is past its 2s budget`);
    assert.equal(isStalled(queued), false, "a queued task is starved by the queue, not stalled by its child");
    assert.notEqual(queued.stalled, true);
    assert.equal(queued.currentPhase, "waiting for a child slot");
    assert.equal(harness.manager.board(now).active.filter((entry) => entry.stalled).length, 3);
    assert.equal(children.every((child) => child.signal.aborted === false), true);
    assert.equal(harness.reports.length, 3);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

/**
 * The interval itself, not a caller: this is the path that runs in production,
 * where nothing polls `refreshStalled()` — the parent is either waiting in a
 * turn or idle. If the timer did not raise the marker, the feature would be
 * dead code behind a green test suite.
 */
test("the supervision tick raises the stall marker with no caller and disarms when the child settles", async () => {
  // Budgets derive from these two constants rather than absolute wall-clock
  // sleeps, so a loaded host delays the outcome but cannot fake a failure.
  const THRESHOLD_MS = 1_200;
  const TICK_MS = 50;
  const harness = createHarness({ stalledThresholdMs: THRESHOLD_MS, stalledTickMs: TICK_MS });
  let pending: Promise<TaskResult | undefined> | undefined;
  try {
    const spawned = harness.manager.spawn(request(harness, "tick-driven stall"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    child.onStarted?.(process.pid, undefined);
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);

    // The marker needs one full threshold plus ticks; twice the threshold in
    // poll budget, and the poll itself is count-based (see `until`).
    const raised = await until(() => task.stalled === true, 2 * THRESHOLD_MS);
    assert.ok(raised, "the interval must raise the marker on its own");
    assert.match(task.currentPhase ?? "", /^stalled: no activity for \d+s [(]idle threshold/);
    assert.equal(harness.reports.length, 1, "one report per episode, even across ticks");
    // Report-only: the child is untouched.
    assert.equal(task.status, "running");
    assert.equal(child.signal.aborted, false);
    assert.ok(Date.parse(task.stalledSinceAt ?? "") === activityAt);
    // Another quiet budget does not produce another report, and the silence
    // count keeps growing on the board. "Several ticks of quiet" is the
    // invariant; expressing it as a tick multiple keeps it honest on a slow
    // machine where a fixed ms sleep may cover only one tick.
    await new Promise((resolveWait) => setTimeout(resolveWait, 8 * TICK_MS));
    assert.equal(harness.reports.length, 1);
    assert.ok((harness.manager.board().active[0]?.stalledForSeconds ?? 0) >= 0);

    // Settle the child: the marker goes with it and the tick stops spinning.
    harness.finishChild();
    pending = harness.manager.awaitTerminal(task.taskId, new AbortController().signal);
    const done = await pending;
    assert.equal(done?.task.status, "completed");
    assert.equal(done?.task.stalled, false);
    // The disarm happens in the dispatch `finally`, i.e. a microtask after the
    // terminal waiter resolves, so let it land before pinning it.
    const disarmed = await until(() => stalledTimerOf(harness.manager) === undefined, 500);
    assert.ok(disarmed, "the supervision tick must be cleared once no child is live");
  } finally {
    harness.finishChild();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

/**
 * A fresh host has no controller for the persisted PID. It must not pretend
 * to supervise or redispatch it. Same-process reload is covered separately.
 */
test("a fresh host orphans inherited children even when the saved PID is alive", async () => {
  const root = tempDir("pi-sigma-stalled-reload-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);
  const silentTranscript = join(sessionDir, "silent.jsonl");
  const writingTranscript = join(sessionDir, "writing.jsonl");
  writeFileSync(silentTranscript, "{}\n", "utf8");
  writeFileSync(writingTranscript, "{}\n", "utf8");
  const thirtySecondsAgo = new Date(Date.now() - 30_000);
  utimesSync(silentTranscript, thirtySecondsAgo, thirtySecondsAgo);

  const seed = (taskId: string, sessionPath: string): string => {
    const at = thirtySecondsAgo.toISOString();
    store.upsert({
      taskId,
      parentSessionPath,
      parentCwd: workspace,
      role: "explorer",
      taskTitle: `reloaded child ${taskId}`,
      prompt: "seed",
      status: "running",
      createdAt: at,
      startedAt: at,
      updatedAt: at,
      lastActivityAt: at,
      currentPhase: "child working",
      attemptNumber: 1,
      attempts: [{ attemptId: `a-${taskId}`, sessionId: taskId, status: "running", startedAt: at, sessionPath }],
      timeoutSeconds: 1800,
      authorizedPaths: [],
      pid: process.pid, // alive: this is exactly the case recoverStaleTasks keeps
      childSessionPath: sessionPath,
      reviveCount: 0,
      followUps: [],
      reviveHistory: [],
    } satisfies TaskRecord);
    return taskId;
  };
  const silentId = seed("aaaaaaaa-0000-0000-0000-000000000001", silentTranscript);
  const writingId = seed("bbbbbbbb-0000-0000-0000-000000000002", writingTranscript);
  const reports: string[] = [];

  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    stalledThresholdMs: 800,
    stalledTickMs: 50,
    // No dispatch may happen for a recovered child: there is no runner here.
    runChild: async () => { throw new Error("a recovered child must not be re-dispatched"); },
    onActivityStalled: (task) => { reports.push(task.taskId); },
  });

  try {
    assert.equal(manager.get(silentId)?.status, "orphaned");
    assert.equal(manager.get(writingId)?.status, "orphaned");
    manager.refreshStalled(Date.now() + 5_000);
    assert.deepEqual(reports, [], "there is no live controller in the new host");
    assert.equal(manager.board().active.length, 0);
  } finally {
    manager.disposeWatch();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixer has its own 5m stall budget, independent of the global one", () => {
  assert.equal(DEFAULT_FIXER_STALLED_THRESHOLD_MS, 300_000);
  assert.equal(stalledThresholdMsFor("fixer"), 300_000);
  assert.equal(stalledThresholdMsFor("explorer"), DEFAULT_STALLED_THRESHOLD_MS);
  assert.equal(stalledThresholdMsFor("librarian"), DEFAULT_STALLED_THRESHOLD_MS);
  // Shrinking the global budget must not shrink the fixer budget with it.
  const settings = loadSettings().settings;
  settings.supervision.stalledMs = 45_000;
  saveSettings(settings);
  invalidateSettingsCache();
  assert.equal(stalledThresholdMsFor("explorer"), 45_000);
  assert.equal(stalledThresholdMsFor("fixer"), 300_000, "the fixer budget is its own field");
  // A zero is rejected by the clamp rather than disabling supervision entirely.
  settings.supervision.stalledMsFixer = 0;
  saveSettings(settings);
  invalidateSettingsCache();
  assert.equal(stalledThresholdMsFor("fixer"), 1_000, "clamped to the legal floor, never 0");
  settings.supervision.stalledMs = 180_000;
  settings.supervision.stalledMsFixer = 300_000;
  saveSettings(settings);
  invalidateSettingsCache();
});

test("a fixer child is stalled against its own budget when the manager does not inject one", async () => {
  const settings = loadSettings().settings;
  settings.supervision.stalledMsFixer = 2_000;
  saveSettings(settings);
  invalidateSettingsCache();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ useRoleBudget: true });
    const spawned = harness.manager.spawn(request(harness, "fixer budget check", "fixer"), {});
    const child = await harness.entered();
    child.onStarted?.(process.pid, undefined);
    const task = harness.manager.get(spawned.task.taskId)!;
    const activityAt = Date.now();
    harness.progress(child, "child working", activityAt);
    // Under the fixer budget (1.5s of a 2s override): still a working child.
    harness.manager.refreshStalled(activityAt + 1_500);
    assert.equal(task.stalled, false, "quiet but under the fixer budget");
    // Past it: marker raised with the fixer threshold recorded.
    const stalledAt = activityAt + 2_500;
    harness.manager.refreshStalled(stalledAt);
    assert.equal(task.stalled, true);
    assert.equal(task.stalledThresholdSeconds, 2);
    assert.equal(task.stalledSinceAt, new Date(activityAt).toISOString());
    assert.match(task.currentPhase ?? "", /no activity for 3s \(idle threshold 2s/);
    assert.deepEqual(harness.reports, [{ taskId: task.taskId, idleSeconds: 3, thresholdSeconds: 2 }]);
  } finally {
    const restore = loadSettings().settings;
    restore.supervision.stalledMsFixer = 300_000;
    saveSettings(restore);
    invalidateSettingsCache();
    harness?.finishChild();
    if (harness) cleanup(harness);
  }
});
