import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import type { ChildInterruptOutcome, ChildRunOptions, ChildRunResult, PersistedState, TaskRecord } from "../../runtime/modules/subagent/types.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";

isolateAgentDir();

class MemoryStore {
  readonly dir: string;
  readonly legacyDir: string;
  private readonly tasks = new Map<string, TaskRecord>();
  constructor(root: string) {
    this.dir = join(root, "state");
    this.legacyDir = join(root, "legacy");
  }
  load(): PersistedState { return { version: 1, tasks: {} }; }
  upsert(task: TaskRecord): void { this.tasks.set(task.taskId, structuredClone(task)); }
  remove(taskId: string): void { this.tasks.delete(taskId); }
  list(parent?: string): TaskRecord[] {
    return [...this.tasks.values()].filter((task) => !parent || task.parentSessionPath === parent).map((task) => structuredClone(task));
  }
}

function result(options: ChildRunOptions, report = "final report"): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: options.sessionId,
    report,
    stderr: "",
    exitCode: 0,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    promptAccepted: true,
    startedAt: now,
    finishedAt: now,
  };
}

function managerWith(
  runChild: (options: ChildRunOptions) => Promise<ChildRunResult>,
  onChildInterrupted?: (task: TaskRecord, info: { at: string; attributedTo: "this-call" | "transcript-evidence" }) => void,
) {
  const root = tempDir("pi-sigma-interrupt-manager-");
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const manager = new TaskManager({
    parentSessionPath: join(root, "parent.jsonl"),
    parentCwd: workspace,
    sessionDir: join(root, "sessions"),
    store: new MemoryStore(root) as never,
    runChild,
    onChildInterrupted,
  });
  return { manager, workspace };
}

function spawn(manager: TaskManager, workspace: string) {
  return manager.spawn({ role: "explorer", task: "inspect", workspaceRoot: workspace }, { allowedReadRoots: [workspace] }).task;
}

async function cleanup(manager: TaskManager, task: TaskRecord, release?: () => void): Promise<void> {
  release?.();
  await manager.awaitTerminal(task.taskId, new AbortController().signal, 2).catch(() => undefined);
  if (task.scratchRoot) {
    try { removeTaskScratchRoot(task.scratchRoot); } catch { /* best effort */ }
  }
}

function activeRunner(outcome: ChildInterruptOutcome) {
  let ready!: () => void;
  let release!: () => void;
  const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const messages: string[] = [];
  let childSignal: AbortSignal | undefined;
  let observeInterrupt: ChildRunOptions["onInterrupted"];
  const runChild = async (options: ChildRunOptions): Promise<ChildRunResult> => {
    childSignal = options.signal;
    options.onFollowUpReady?.(async (message) => {
      messages.push(message);
      return { requestId: `request-${messages.length}`, queued: true, ackedAt: new Date().toISOString() };
    });
    observeInterrupt = options.onInterrupted;
    options.onInterruptReady?.(async () => {
      if (outcome.took && outcome.abortedRecord) {
        options.onInterrupted?.({ at: new Date().toISOString(), attributedTo: "this-call" });
      }
      return outcome;
    });
    ready();
    await gate;
    return result(options);
  };
  return {
    runChild,
    readyPromise,
    release: () => release(),
    messages,
    signal: () => childSignal,
    manualInterrupt: (at = new Date().toISOString()) => observeInterrupt?.({ at, attributedTo: "transcript-evidence" }),
  };
}

test("TaskManager interrupt rejects an unknown task", async () => {
  const harness = managerWith(async (options) => result(options));
  await assert.rejects(harness.manager.interrupt("missing"), /task not found/);
});

test("TaskManager interrupt rejects a non-running task", async () => {
  const harness = managerWith(async (options) => result(options));
  const task = spawn(harness.manager, harness.workspace);
  await harness.manager.awaitTerminal(task.taskId, new AbortController().signal, 2);
  await assert.rejects(harness.manager.interrupt(task.taskId), /only running or retrying/);
  await cleanup(harness.manager, task);
});

test("TaskManager interrupt rejects an attempt-id channel mismatch", async () => {
  const runner = activeRunner({ took: true, via: "status", before: "working", after: "idle", abortedRecord: false, attributedTo: "this-call" });
  const harness = managerWith(runner.runChild);
  const task = spawn(harness.manager, harness.workspace);
  await runner.readyPromise;
  const channels = (harness.manager as unknown as { interruptChannels: Map<string, unknown> }).interruptChannels;
  channels.set(task.taskId, { attemptId: "different-attempt", interrupt: async () => ({}) });
  try {
    await assert.rejects(harness.manager.interrupt(task.taskId), /between attempts/);
  } finally {
    await cleanup(harness.manager, task, runner.release);
  }
});

test("TaskManager returns blocked and other took:false outcomes without embellishment", async () => {
  const blocked: ChildInterruptOutcome = {
    took: false,
    via: "unknown",
    before: "blocked",
    after: "blocked",
    abortedRecord: false,
    attributedTo: "this-call",
    reason: "this is a dialog for a human to answer; the parent may cancel it but cannot approve it",
  };
  const runner = activeRunner(blocked);
  const harness = managerWith(runner.runChild);
  const task = spawn(harness.manager, harness.workspace);
  await runner.readyPromise;
  try {
    const outcome = await harness.manager.interrupt(task.taskId);
    assert.equal(outcome.took, false);
    assert.equal(outcome.before, "blocked");
    assert.match(outcome.reason ?? "", /human to answer/);
    assert.equal(task.status, "running");
  } finally {
    await cleanup(harness.manager, task, runner.release);
  }
});

test("each transcript-observed interrupt reports once and a later aborted record resets the episode", async () => {
  const runner = activeRunner({ took: false, via: "unknown", before: "idle", after: "idle", abortedRecord: false, attributedTo: "this-call" });
  const notices: string[] = [];
  const harness = managerWith(runner.runChild, (_task, info) => notices.push(info.at));
  const task = spawn(harness.manager, harness.workspace);
  await runner.readyPromise;
  try {
    runner.manualInterrupt("2026-01-01T00:00:00.000Z");
    assert.deepEqual(notices, ["2026-01-01T00:00:00.000Z"]);
    // Repeating manager-side reporting for the same episode is impossible: the
    // runner callback is record-triggered. A genuinely new record gets a new at.
    runner.manualInterrupt("2026-01-01T00:01:00.000Z");
    assert.deepEqual(notices, ["2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z"]);
    assert.equal(task.status, "running");
    assert.equal(runner.signal()?.aborted, false);
  } finally {
    await cleanup(harness.manager, task, runner.release);
  }
});

test("concurrent TaskManager interrupts send once, reject the duplicate, and release the lock", async () => {
  let ready!: () => void;
  let releaseRun!: () => void;
  let releaseFirstInterrupt!: () => void;
  const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
  const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
  const firstInterruptGate = new Promise<void>((resolve) => { releaseFirstInterrupt = resolve; });
  let interruptCalls = 0;
  let childSignal: AbortSignal | undefined;
  const interruptOutcome: ChildInterruptOutcome = {
    took: false,
    via: "unknown",
    before: "working",
    after: "working",
    abortedRecord: false,
    attributedTo: "this-call",
    reason: "no evidence",
  };
  const runChild = async (options: ChildRunOptions): Promise<ChildRunResult> => {
    childSignal = options.signal;
    options.onInterruptReady?.(async () => {
      interruptCalls += 1;
      if (interruptCalls === 1) await firstInterruptGate;
      return interruptOutcome;
    });
    ready();
    await runGate;
    return result(options);
  };
  const harness = managerWith(runChild);
  const task = spawn(harness.manager, harness.workspace);
  await readyPromise;
  try {
    const first = harness.manager.interrupt(task.taskId);
    assert.equal(interruptCalls, 1, "the first call entered the sender");
    await assert.rejects(harness.manager.interrupt(task.taskId), /interrupt in progress/);
    assert.equal(interruptCalls, 1, "the concurrent call must not invoke the sender");
    assert.equal(task.status, "running", "duplicate rejection must not terminalize the task");
    assert.equal(childSignal?.aborted, false, "duplicate rejection must not cancel the child");

    releaseFirstInterrupt();
    assert.equal((await first).took, false);
    const later = await harness.manager.interrupt(task.taskId);
    assert.equal(later.took, false);
    assert.equal(interruptCalls, 2, "a settled first call releases the per-task lock");
  } finally {
    await cleanup(harness.manager, task, releaseRun);
  }
});

test("a confirmed interrupt survives redirect failure when the task settles concurrently", async () => {
  let ready!: () => void;
  let releaseRun!: () => void;
  let interruptStarted!: () => void;
  let releaseInterrupt!: () => void;
  const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
  const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
  const interruptStartedPromise = new Promise<void>((resolve) => { interruptStarted = resolve; });
  const interruptGate = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
  let followUpCalls = 0;
  const runChild = async (options: ChildRunOptions): Promise<ChildRunResult> => {
    options.onFollowUpReady?.(async () => {
      followUpCalls += 1;
      return { requestId: "unexpected", queued: true };
    });
    options.onInterruptReady?.(async () => {
      interruptStarted();
      await interruptGate;
      return {
        took: true,
        via: "status",
        before: "working",
        after: "idle",
        abortedRecord: false,
        attributedTo: "this-call",
      };
    });
    ready();
    await runGate;
    return result(options, "settled while redirect was pending");
  };
  const harness = managerWith(runChild);
  const task = spawn(harness.manager, harness.workspace);
  await readyPromise;
  try {
    const pending = harness.manager.interrupt(task.taskId, "redirect after ESC");
    await interruptStartedPromise;
    releaseRun();
    await harness.manager.awaitTerminal(task.taskId, new AbortController().signal, 2);
    assert.equal(task.status, "completed");
    assert.equal(task.currentPhase, "completed");

    releaseInterrupt();
    const delivery = await pending;
    assert.equal(delivery.took, true, "settlement must not erase confirmed ESC evidence");
    assert.equal(delivery.redirect?.queued, false);
    assert.match(delivery.redirect?.error ?? "", /task .* is completed/);
    assert.equal(followUpCalls, 0, "a settled task must not invoke the stale follow-up sender");
    assert.equal(task.currentPhase, "completed", "late interrupt completion must not overwrite terminal phase");
  } finally {
    await cleanup(harness.manager, task);
  }
});

test("interrupt plus redirect keeps status, signal, and follow-up channel alive", async () => {
  const runner = activeRunner({ took: true, via: "aborted-record", before: "working", after: "idle", abortedRecord: true, attributedTo: "this-call" });
  const notices: Array<{ taskId: string; at: string }> = [];
  const harness = managerWith(runner.runChild, (noticedTask, info) => notices.push({ taskId: noticedTask.taskId, at: info.at }));
  const task = spawn(harness.manager, harness.workspace);
  await runner.readyPromise;
  try {
    const outcome = await harness.manager.interrupt(task.taskId, "report current state and finish");
    assert.equal(outcome.took, true);
    assert.equal(outcome.redirect?.queued, true);
    assert.deepEqual(runner.messages, ["report current state and finish"]);
    assert.equal(task.status, "running", "interrupt must not write task lifecycle");
    assert.equal(runner.signal()?.aborted, false, "interrupt must not fire the runner AbortController");

    const later = await harness.manager.sendMessage(task.taskId, "one more detail");
    assert.equal(later.queued, true, "interrupt must not delete the follow-up channel");
    assert.deepEqual(runner.messages, ["report current state and finish", "one more detail"]);
    assert.match(task.currentPhase ?? "", /interrupted by parent/);
    assert.deepEqual(notices, [], "an acknowledged redirect suppresses the unattended-interrupt push");

    runner.release();
    const completed = await harness.manager.awaitTerminal(task.taskId, new AbortController().signal, 2);
    assert.equal(completed?.task.status, "completed", "a new report after explicit direction still completes the interrupted child");
    assert.equal(completed?.report, "final report");
    assert.equal(task.attempts.length, 1, "a successful post-interrupt report needs no sibling attempt");
  } finally {
    await cleanup(harness.manager, task, runner.release);
  }
});

test("an interrupted cancelled result never retries even if stale infrastructure flags remain", async () => {
  let runs = 0;
  const harness = managerWith(async (options) => {
    runs += 1;
    options.onInterrupted?.({ at: new Date().toISOString(), attributedTo: "transcript-evidence" });
    return {
      ...result(options, ""),
      exitCode: 130,
      cancelled: true,
      infraFailure: true,
      retryable: true,
      failureKind: "premature_exit",
      error: "pane disappeared after the aborted turn",
    };
  });
  const task = spawn(harness.manager, harness.workspace);
  try {
    const terminal = await harness.manager.awaitTerminal(task.taskId, new AbortController().signal, 2);
    assert.equal(terminal?.task.status, "cancelled");
    assert.equal(runs, 1, "cancellation must take precedence over retryable infrastructure failure");
    assert.equal(task.attempts.length, 1);
    assert.equal(task.attempts[0].status, "cancelled");
    assert.equal(task.attempts[0].exitCode, 130);
    assert.equal(task.pendingRevive, undefined);
  } finally {
    await cleanup(harness.manager, task);
  }
});

test("an ordinary premature exit still retries within the configured attempt budget", async () => {
  let runs = 0;
  const harness = managerWith(async (options) => {
    runs += 1;
    return {
      ...result(options, ""),
      exitCode: 1,
      infraFailure: true,
      retryable: true,
      failureKind: "premature_exit",
      error: "pane disappeared without interruption evidence",
    };
  });
  const task = spawn(harness.manager, harness.workspace);
  try {
    const terminal = await harness.manager.awaitTerminal(task.taskId, new AbortController().signal, 3);
    assert.equal(terminal?.task.status, "failed");
    assert.equal(runs, 3, "ordinary infrastructure failure keeps the default three-attempt budget");
    assert.equal(task.attempts.length, 3);
    assert.ok(task.attempts.every((attempt) => attempt.status === "failed"));
    assert.ok(task.attempts.every((attempt) => attempt.failureKind === "premature_exit"));
    assert.equal(new Set(task.attempts.map((attempt) => attempt.sessionId)).size, 3, "retries create new sibling sessions");
  } finally {
    await cleanup(harness.manager, task);
  }
});
