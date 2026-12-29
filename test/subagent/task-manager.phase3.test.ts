import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { tempDir, test } from "../temp-dir.ts";
import { createTaskScratchRoot, removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { guardToolPath } from "../../runtime/child/access-guard.ts";
import { envelopePath } from "../../runtime/modules/subagent/pane-runner.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { submitAndWait } from "../manager-submit.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

// The reuse pool geometry this suite asserts on comes from the settings file, so
// pin the agent dir to a throwaway one; otherwise a developer's own
// `pi-sigma.json` decides the expected cap and window.
isolateAgentDir();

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

  seed(task: TaskRecord): void {
    this.tasks.set(task.taskId, structuredClone(task));
  }
}

interface Harness {
  root: string;
  workspace: string;
  parentSessionPath: string;
  sessionDir: string;
  store: MemoryStore;
  calls: { count: number };
  manager: TaskManager;
}

function createHarness(): Harness {
  const root = tempDir("pi-sigma-phase3-test-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);
  const calls = { count: 0 };
  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    runChild: successfulRunner(calls),
  });
  return { root, workspace, parentSessionPath, sessionDir, store, calls, manager };
}

function successfulRunner(calls: { count: number }) {
  return async (options: ChildRunOptions): Promise<ChildRunResult> => {
    calls.count += 1;
    const now = new Date().toISOString();
    return {
      sessionId: options.sessionId,
      sessionPath: join(options.sessionDir, `${options.sessionId}.jsonl`),
      report: `complete report ${calls.count}`,
      stderr: "",
      exitCode: 0,
      cancelled: false,
      infraFailure: false,
      retryable: false,
      promptAccepted: true,
      startedAt: now,
      finishedAt: now,
    };
  };
}

function request(harness: Harness, task = "Inspect the workspace") {
  return {
    role: "explorer" as const,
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
      // Best effort scratch cleanup.
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

test("a revived session keeps its owning scratch root so its brief stays readable", async () => {
  const harness = createHarness();
  const runs: ChildRunOptions[] = [];
  const runChild = async (options: ChildRunOptions): Promise<ChildRunResult> => {
    runs.push(options);
    const sessionPath = join(options.sessionDir, `${options.sessionId}.jsonl`);
    writeFileSync(sessionPath, "{}\n", "utf8");
    const now = new Date().toISOString();
    return {
      sessionId: options.sessionId,
      sessionPath,
      report: `complete report ${runs.length}`,
      stderr: "",
      exitCode: 0,
      cancelled: false,
      infraFailure: false,
      retryable: false,
      promptAccepted: true,
      startedAt: now,
      finishedAt: now,
    };
  };
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild,
  });

  try {
    const first = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
    await harness.manager.revive(
      { taskId: first.task.taskId, message: "Read the updated brief and continue" },
      new AbortController().signal,
    );

    assert.equal(runs.length, 2);
    const originalScratch = runs[0].scratchRoot!;
    const reviveBrief = envelopePath(runs[1]);
    assert.equal(runs[1].scratchRoot, originalScratch, "revive must retain the owning task's authorized scratch root");

    const preservedSessionRoots = [harness.workspace, originalScratch];
    assert.equal(
      guardToolPath("read", { path: reviveBrief }, harness.workspace, preservedSessionRoots, "read", undefined, originalScratch),
      undefined,
      "the preserved child session must be able to read its revive brief",
    );
    assert.equal(
      guardToolPath("read", { path: join(harness.root, "unrelated-tmp.md") }, harness.workspace, preservedSessionRoots, "read", undefined, originalScratch)?.block,
      true,
      "an unrelated temporary path must remain blocked",
    );
    assert.equal(
      guardToolPath("read", { path: join(harness.root, "outside-workspace.md") }, harness.workspace, [harness.workspace], "read")?.block,
      true,
      "a path outside the workspace must remain blocked",
    );

    const persistedTask = harness.store.list().find((task) => task.taskId === first.task.taskId)!;
    const legacyScratchRoot = `${createTaskScratchRoot(first.task.taskId)}-revive-1-deadbeef`;
    harness.store.seed({
      ...persistedTask,
      scratchRoot: legacyScratchRoot,
      readRoots: [...(persistedTask.readRoots?.filter((root) => root !== originalScratch) ?? []), legacyScratchRoot],
    });
    harness.manager = new TaskManager({
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild,
    });

    await harness.manager.revive(
      { taskId: first.task.taskId, message: "Resume a task persisted by the legacy rotating revive code" },
      new AbortController().signal,
    );

    assert.equal(runs.length, 3);
    assert.equal(
      runs[2].scratchRoot,
      createTaskScratchRoot(first.task.taskId),
      "a legacy rotated persisted root must heal to the session's stable scratch root",
    );
    const legacyReviveBrief = envelopePath(runs[2]);
    assert.equal(
      guardToolPath("read", { path: legacyReviveBrief }, harness.workspace, preservedSessionRoots, "read", undefined, originalScratch),
      undefined,
      "the preserved child session must be able to read a legacy task's revive brief",
    );
  } finally {
    cleanup(harness);
  }
});

test("spawn returns immediately, harvest names the running child, and awaitTerminal delivers the report", async () => {
  const harness = createHarness();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      await gate;
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: "spawned report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const spawned = harness.manager.spawn(request(harness, "Spawn task"));
    assert.equal(spawned.duplicateSuppressed, false);
    assert.ok(spawned.task.taskId);
    assert.ok(
      ["queued", "starting", "running"].includes(spawned.task.status),
      `spawn returned synchronously in an active state, got ${spawned.task.status}`,
    );

    // The non-blocking read names the running child without waiting, and does
    // not reconcile a report it did not return.
    const before = harness.manager.harvest([spawned.task.taskId]);
    assert.equal(typeof (before as unknown as { then?: unknown }).then, "undefined");
    assert.deepEqual(before.unfinished, [spawned.task.taskId]);
    assert.equal(before.items.length, 0);
    assert.equal(harness.manager.status(spawned.task.taskId).status, "running", "child is still working while the parent continues");
    assert.notEqual(harness.manager.status(spawned.task.taskId).reconciled, true, "unfinished reports must remain due for push");

    release?.();
    // awaitTerminal stays the real internal wait primitive; here it is driven
    // by the test instead of a tool return path.
    const settled = await harness.manager.awaitTerminal(spawned.task.taskId, new AbortController().signal, 10);
    assert.ok(settled);
    assert.equal(settled.task.status, "completed");
    assert.equal(settled.report, "spawned report");

    // Harvest reconciles reports it returns; subsequent default sweeps omit them.
    const after = harness.manager.harvest([spawned.task.taskId]);
    assert.deepEqual(after.unfinished, []);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].taskId, spawned.task.taskId);
    assert.equal(after.items[0].status, "completed");
    assert.equal(after.items[0].report, "spawned report");
    // E7: harvested terminal reports are reconciled.
    const status = harness.manager.status(spawned.task.taskId);
    assert.equal(status.reconciled, true);
    assert.equal(harness.manager.status(spawned.task.taskId).status, "completed");
    assert.equal(harness.manager.harvest().items.length, 0, "a reconciled report is not harvested twice by the default sweep");
    const reread = harness.manager.harvest([spawned.task.taskId]);
    assert.equal(reread.items.length, 1, "explicit ids may reread a reconciled report");
    assert.equal(reread.items[0].report, "spawned report");
  } finally {
    release?.();
    cleanup(harness);
  }
});

test("awaitTerminal waits only for the specified task and leaves the others running", async () => {
  const harness = createHarness();
  let releaseSecond: (() => void) | undefined;
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  let calls = 0;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      if (calls === 2) await secondGate;
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: `report ${calls}`,
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  let firstTaskId: string | undefined;
  let secondTaskId: string | undefined;
  try {
    const first = harness.manager.spawn(request(harness, "First task"));
    const second = harness.manager.spawn(request(harness, "Second task"));
    firstTaskId = first.task.taskId;
    secondTaskId = second.task.taskId;

    // Wait only for the first task; the second is still gated and must not block us.
    const settled = await harness.manager.awaitTerminal(firstTaskId!, new AbortController().signal, 10);
    assert.equal(settled?.task.taskId, firstTaskId);
    assert.equal(harness.manager.status(secondTaskId).status, "running");

    // The non-blocking sweep names exactly the two tasks (one terminal, one
    // still running) without waiting for either.
    const sweep = harness.manager.harvest([firstTaskId!, secondTaskId!]);
    assert.deepEqual(sweep.unfinished, [secondTaskId]);
    assert.equal(sweep.items.length, 1);
    assert.equal(sweep.items[0].taskId, firstTaskId);

    // Now settle the second one too.
    releaseSecond?.();
    const secondSettled = await harness.manager.awaitTerminal(secondTaskId!, new AbortController().signal, 10);
    assert.equal(secondSettled?.task.taskId, secondTaskId);
    assert.equal(secondSettled?.report, "report 2");
  } finally {
    releaseSecond?.();
    cleanup(harness);
  }
});

test("awaitTerminal timeout returns undefined without cancelling children", async () => {
  const harness = createHarness();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      await gate;
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: "late report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const spawned = harness.manager.spawn(request(harness, "Slow task"));
    const snapshot = await harness.manager.awaitTerminal(spawned.task.taskId, new AbortController().signal, 1);
    assert.equal(snapshot, undefined);
    // The child is still running; a wait timeout must NOT have cancelled it.
    assert.equal(harness.manager.status(spawned.task.taskId).status, "running");
    const nonBlocking = harness.manager.harvest([spawned.task.taskId]);
    assert.deepEqual(nonBlocking.unfinished, [spawned.task.taskId]);
    assert.equal(nonBlocking.items.length, 0);

    release?.();
    const collected = await harness.manager.awaitTerminal(spawned.task.taskId, new AbortController().signal, 10);
    assert.ok(collected);
    assert.equal(collected.report, "late report");
  } finally {
    release?.();
    cleanup(harness);
  }
});

test("aborting an awaitTerminal waiter leaves the child and background waiter intact", async () => {
  const harness = createHarness();
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let childSignal: AbortSignal | undefined;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      childSignal = options.signal;
      await gate;
      return successfulRunner(harness.calls)(options);
    },
  });

  const controller = new AbortController();
  let background: ReturnType<TaskManager["awaitTerminal"]> | undefined;
  try {
    const { task } = harness.manager.spawn(request(harness, "Detached wait"));
    background = harness.manager.awaitTerminal(task.taskId, new AbortController().signal);
    const interrupted = harness.manager.awaitTerminal(task.taskId, controller.signal);
    controller.abort();
    assert.equal(await interrupted, undefined);
    assert.equal(await harness.manager.awaitTerminal(task.taskId, controller.signal), undefined, "an already-aborted waiter also detaches");
    assert.equal(childSignal?.aborted, false, "waiter abort must not cancel the runner");
    assert.equal(harness.manager.status(task.taskId).status, "running");
    assert.notEqual(harness.manager.status(task.taskId).reconciled, true);
    assert.deepEqual(harness.manager.harvest([task.taskId]).unfinished, [task.taskId]);

    release();
    const settled = await background;
    assert.equal(settled?.task.status, "completed");
    assert.equal(settled?.report, "complete report 1", "the push-style waiter must still receive the report");
    assert.notEqual(harness.manager.status(task.taskId).reconciled, true, "waiting itself does not consume the report");
    assert.equal(harness.manager.harvest().items[0]?.taskId, task.taskId);
  } finally {
    release();
    await background;
    cleanup(harness);
  }
});

for (const preAborted of [false, true]) {
  test(`test-side submitAndWait cancels but waits for runner settlement (pre-aborted=${preAborted})`, async () => {
    const harness = createHarness();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let childSignal: AbortSignal | undefined;
    harness.manager = new TaskManager({
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
        childSignal = options.signal;
        await gate;
        return {
          ...await successfulRunner(harness.calls)(options),
          cancelled: options.signal.aborted,
          report: "report after runner shutdown",
        };
      },
    });

    let pending: ReturnType<typeof submitAndWait> | undefined;
    const controller = new AbortController();
    if (preAborted) controller.abort();
    try {
      let returned = false;
      pending = submitAndWait(harness.manager, request(harness, "Cancel test helper"), controller.signal)
        .then((result) => { returned = true; return result; });
      if (!preAborted) controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(childSignal?.aborted, true);
      assert.equal(harness.manager.list()[0]?.status, "cancelled");
      assert.equal(returned, false, "the helper must not return a provisional cancellation result before runner shutdown");

      const taskId = harness.manager.list()[0].taskId;
      assert.throws(() => harness.manager.startRevive({ taskId, message: "too soon" }, new AbortController().signal),
        /still shutting down/);
      const late = harness.manager.awaitTerminal(taskId, new AbortController().signal);
      release();
      const settled = await pending;
      assert.equal((await late)?.report, "report after runner shutdown", "late observers need the same final report");
      assert.equal(settled.task.status, "cancelled");
      assert.equal(settled.task.attempts.at(-1)?.status, "cancelled");
      assert.equal(settled.report, "report after runner shutdown");
      assert.equal(settled.task.reconciled, false);
      assert.equal(harness.calls.count, 1, "cancellation must not retry");
    } finally {
      release();
      await pending;
      cleanup(harness);
    }
  });
}

test("multiple awaitTerminal waiters on the same task all receive the terminal result", async () => {
  const harness = createHarness();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      await gate;
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: "shared report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const spawned = harness.manager.spawn(request(harness, "Shared task"));
    const signal = new AbortController().signal;
    const waiterA = harness.manager.awaitTerminal(spawned.task.taskId, signal, 10);
    const waiterB = harness.manager.awaitTerminal(spawned.task.taskId, signal, 10);
    release?.();
    const [a, b] = await Promise.all([waiterA, waiterB]);
    assert.equal(a?.report, "shared report");
    assert.equal(b?.report, "shared report");
    // The terminal report is then consumed by the non-blocking harvest, which
    // reconciles it.
    const harvested = harness.manager.harvest([spawned.task.taskId]);
    assert.equal(harvested.items.length, 1);
    assert.equal(harvested.items[0].report, "shared report");
    assert.equal(harness.manager.status(spawned.task.taskId).reconciled, true);
  } finally {
    release?.();
    cleanup(harness);
  }
});

test("completed tasks continue in the same session with a continuation envelope", async () => {
  const harness = createHarness();
  const childSessionPath = join(harness.sessionDir, "continued-child.jsonl");
  mkdirSync(harness.sessionDir, { recursive: true });
  writeFileSync(childSessionPath, "{}\n", "utf8");
  const sessionIds: string[] = [];
  const childPrompts: string[] = [];
  let calls = 0;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      sessionIds.push(options.sessionId);
      childPrompts.push(options.childPrompt ?? "");
      options.onStarted?.(1234, childSessionPath);
      const now = new Date().toISOString();
      if (calls === 1) {
        return {
          sessionId: options.sessionId,
          sessionPath: childSessionPath,
          report: [
            "# Pi Sigma task report",
            "",
            "## Conclusion",
            "",
            "The workspace is understood and the fix is prepared.",
            "",
            "## Evidence / sources",
            "",
            "- DESIGN.md reviewed",
            "",
          ].join("\n"),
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
      return {
        sessionId: options.sessionId,
        sessionPath: childSessionPath,
        report: "continued complete report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    // Exercise the public sequence without the test helper's extra promise
    // turns. A returned result must be safe to continue immediately.
    const { task } = harness.manager.spawn(request(harness, "Inspect and prepare"));
    const completed = await harness.manager.awaitTerminal(task.taskId, new AbortController().signal);
    assert.ok(completed);
    assert.equal(completed.task.status, "completed");

    const continued = await harness.manager.revive({
      taskId: completed.task.taskId,
      message: "Tests failed on line 42; fix it now.",
    }, new AbortController().signal);

    assert.equal(continued.task.taskId, completed.task.taskId);
    assert.equal(continued.task.status, "completed");
    assert.equal(continued.report, "continued complete report");
    assert.equal(sessionIds[1], sessionIds[0], "continuation must reuse the same native session");
    assert.match(childPrompts[1], /\[Pi Sigma continuation — building on your completed task\]/);
    assert.match(childPrompts[1], /Your previous report concluded: The workspace is understood and the fix is prepared\./);
    assert.match(childPrompts[1], /New requirements \/ feedback: Tests failed on line 42; fix it now\./);
    assert.equal(continued.task.reviveCount, 1);
    assert.equal(continued.task.reviveHistory?.[0].kind, "continuation");
    assert.equal(continued.task.attempts[1].resumed, true);
  } finally {
    cleanup(harness);
  }
});

test("continuation envelopes prefer a Conclusion section and fall back to a truncated body excerpt", async () => {
  const longBody = "A".repeat(700);
  const cases: Array<{ name: string; priorReport: string; check: (prompt: string) => void }> = [
    {
      name: "Conclusion section wins over the rest of the report",
      priorReport: [
        "# Pi Sigma task report",
        "",
        "## Conclusion",
        "",
        "  The conclusion wins.  ",
        "\tWith supporting detail.\t",
        "",
        "## Evidence / sources",
        "",
        "body evidence should not be quoted",
      ].join("\n"),
      check: (prompt) => {
        assert.match(prompt, /Your previous report concluded: The conclusion wins\. With supporting detail\./);
        assert.doesNotMatch(prompt, /body evidence should not be quoted/);
      },
    },
    {
      name: "headingless prose falls back to the report body",
      priorReport: "  Plain prose without any headings\r\n\r\n\tstill counts as the report body.  ",
      check: (prompt) => {
        assert.match(
          prompt,
          /Your previous report concluded: Plain prose without any headings still counts as the report body\./,
        );
      },
    },
    {
      name: "list-only report falls back to the report body",
      priorReport: ["- checked DESIGN.md", "- patched runtime/modules/subagent/task-manager.ts"].join("\n"),
      check: (prompt) => {
        assert.ok(
          prompt.includes("Your previous report concluded: - checked DESIGN.md - patched runtime/modules/subagent/task-manager.ts"),
          "list body must be normalized into the continuation envelope",
        );
      },
    },
    {
      name: "an empty Conclusion falls back to other report body text",
      priorReport: "## Conclusion\n \t\n## Evidence\n  The fix is implemented.\n\tTests were not run.  ",
      check: (prompt) => {
        assert.match(prompt, /Your previous report concluded: The fix is implemented\. Tests were not run\./);
        assert.doesNotMatch(prompt, /Your previous report concluded: ##/);
      },
    },
    {
      name: "code-only report falls back to the report body",
      priorReport: "```ts\n  const answer = 42;\n```",
      check: (prompt) => {
        assert.ok(prompt.includes("Your previous report concluded: ```ts const answer = 42; ```"));
      },
    },
    {
      name: "whitespace-only report is unavailable",
      priorReport: " \t\r\n  \n\t",
      check: (prompt) => {
        assert.match(prompt, /Your previous report is not available in the parent runtime\./);
        assert.doesNotMatch(prompt, /Your previous report concluded:/);
      },
    },
    {
      name: "heading-only report has no usable body",
      priorReport: "# Conclusion\n\n## Evidence / sources\n",
      check: (prompt) => {
        assert.match(prompt, /Your previous report is not available in the parent runtime\./);
      },
    },
    {
      name: "over-long body is truncated with the shared ellipsis budget",
      priorReport: longBody,
      check: (prompt) => {
        assert.equal(prompt.match(/^Your previous report concluded: (.*)$/m)?.[1], `${"A".repeat(597)}...`);
      },
    },
    {
      name: "over-long Conclusion uses the same truncation budget",
      priorReport: `### 1. cOnClUsIoN\n${longBody}\n## Evidence\nDo not quote this evidence.`,
      check: (prompt) => {
        assert.equal(prompt.match(/^Your previous report concluded: (.*)$/m)?.[1], `${"A".repeat(597)}...`);
        assert.doesNotMatch(prompt, /Do not quote this evidence\./);
      },
    },
    ...[false, true].map((withConclusion) => ({
      name: `exactly 600 characters are preserved in ${withConclusion ? "Conclusion" : "body"}`,
      priorReport: `${withConclusion ? "## Conclusion\n" : ""}${"B".repeat(600)}`,
      check: (prompt: string) => {
        assert.equal(prompt.match(/^Your previous report concluded: (.*)$/m)?.[1], "B".repeat(600));
      },
    })),
  ];

  for (const [index, item] of cases.entries()) {
    const harness = createHarness();
    const childSessionPath = join(harness.sessionDir, `continuation-excerpt-${index}.jsonl`);
    mkdirSync(harness.sessionDir, { recursive: true });
    writeFileSync(childSessionPath, "{}\n", "utf8");
    const childPrompts: string[] = [];
    let calls = 0;
    const managerOptions = {
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
        calls += 1;
        childPrompts.push(options.childPrompt ?? "");
        options.onStarted?.(4000 + index, childSessionPath);
        const now = new Date().toISOString();
        return {
          sessionId: options.sessionId,
          sessionPath: childSessionPath,
          // Blank child output cannot complete a task; seed that prior-report
          // state below instead of changing completion semantics for this test.
          report: calls === 1 ? (item.priorReport.trim() ? item.priorReport : "initial report") : "continued report",
          stderr: "",
          exitCode: 0,
          cancelled: false,
          infraFailure: false,
          retryable: false,
          promptAccepted: true,
          startedAt: now,
          finishedAt: now,
        };
      },
    };
    harness.manager = new TaskManager(managerOptions);

    try {
      const completed = await submitAndWait(harness.manager, request(harness, `Continue ${item.name}`), new AbortController().signal);
      assert.equal(completed.task.status, "completed", item.name);
      if (!item.priorReport.trim()) {
        harness.store.seed({ ...completed.task, finalReport: item.priorReport });
        harness.manager = new TaskManager(managerOptions);
      }
      const continued = await harness.manager.revive({
        taskId: completed.task.taskId,
        message: "follow up",
      }, new AbortController().signal);
      assert.equal(continued.task.reviveHistory?.[0].kind, "continuation", item.name);
      item.check(childPrompts[1] ?? "");
    } finally {
      cleanup(harness);
    }
  }
});

test("cancel-based revive keeps the revive envelope kind", async () => {
  const harness = createHarness();
  const childSessionPath = join(harness.sessionDir, "revive-kind.jsonl");
  mkdirSync(harness.sessionDir, { recursive: true });
  writeFileSync(childSessionPath, "{}\n", "utf8");
  const childPrompts: string[] = [];
  let calls = 0;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      childPrompts.push(options.childPrompt ?? "");
      options.onStarted?.(3000, childSessionPath);
      const now = new Date().toISOString();
      if (calls === 1) {
        return {
          sessionId: options.sessionId,
          sessionPath: childSessionPath,
          report: "",
          stderr: "provider stopped",
          exitCode: 1,
          cancelled: false,
          infraFailure: true,
          retryable: false,
          failureKind: "process_error",
          promptAccepted: true,
          error: "provider stopped",
          startedAt: now,
          finishedAt: now,
        };
      }
      return {
        sessionId: options.sessionId,
        sessionPath: childSessionPath,
        report: "revived ok",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const failed = await submitAndWait(harness.manager, request(harness, "Revive kind"), new AbortController().signal);
    const revived = await harness.manager.revive({ taskId: failed.task.taskId, message: "try again" }, new AbortController().signal);
    assert.match(childPrompts[1], /\[Pi Sigma revive — resuming your previous session\]/);
    assert.equal(revived.task.reviveHistory?.[0].kind, "revive");
    assert.equal(revived.task.status, "completed");
  } finally {
    cleanup(harness);
  }
});

test("reuse eligibility respects window, per-role cap, and revive budget", () => {
  const root = tempDir("pi-sigma-phase3-reuse-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);
  try {
    const makeTerminal = (role: "explorer" | "fixer", hoursAgo: number, reviveCount = 0, status = "completed"): TaskRecord => {
      const taskId = crypto.randomUUID();
      const finishedAt = new Date(Date.now() - hoursAgo * 60 * 60 * 1_000).toISOString();
      const task: TaskRecord = {
        taskId,
        parentSessionPath,
        parentCwd: workspace,
        role,
        taskTitle: `task ${taskId.slice(0, 4)}`,
        prompt: "seed",
        status: status as TaskRecord["status"],
        createdAt: finishedAt,
        updatedAt: finishedAt,
        finishedAt,
        attemptNumber: 1,
        attempts: [],
        timeoutSeconds: 1800,
        authorizedPaths: [],
        reviveCount,
        followUps: [],
        reviveHistory: [],
        reconciled: true,
      };
      store.seed(task);
      return task;
    };

    const recent = makeTerminal("explorer", 0.1);
    const stale = makeTerminal("explorer", 3);
    const overBudget = makeTerminal("explorer", 0.1, 3);
    const fixerA = makeTerminal("fixer", 0.1);
    const fixerB = makeTerminal("fixer", 0.2);
    const fixerC = makeTerminal("fixer", 0.3);

    // The manager must observe the seeded records, so construct it after seeding.
    const manager = new TaskManager({
      parentSessionPath,
      parentCwd: workspace,
      sessionDir,
      store: store as never,
      runChild: successfulRunner({ count: 0 }),
    });

    assert.equal(manager.reusable(recent.taskId), true, "fresh terminal task is reusable");
    assert.equal(manager.reusable(stale.taskId), false, "outside the 120m window is not reusable");
    assert.equal(manager.reusable(overBudget.taskId), false, "revive budget exhausted is not reusable");
    assert.equal(manager.reusable(fixerA.taskId), true, "newest fixer session is reusable");
    assert.equal(manager.reusable(fixerB.taskId), true, "second-newest fixer session is within maxSessionsPerRole=2");
    assert.equal(manager.reusable(fixerC.taskId), false, "third-newest fixer session exceeds maxSessionsPerRole=2");
  } finally {
    for (const task of store.list()) {
      if (!task.scratchRoot) continue;
      try {
        removeTaskScratchRoot(task.scratchRoot);
      } catch {
        // Best effort scratch cleanup.
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
