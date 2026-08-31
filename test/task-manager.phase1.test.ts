import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeTaskScratchRoot } from "../runtime/path-policy.ts";
import { TaskManager } from "../runtime/task-manager.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  TaskRecord,
} from "../runtime/types.ts";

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
  extraRoot: string;
  parentSessionPath: string;
  sessionDir: string;
  store: MemoryStore;
  calls: { count: number };
  manager: TaskManager;
}

function createHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "pi-sigma-phase1-test-"));
  const workspace = join(root, "workspace");
  const extraRoot = join(root, "extra");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(extraRoot, { recursive: true });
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
  return { root, workspace, extraRoot, parentSessionPath, sessionDir, store, calls, manager };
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
      // /tmp cleanup is best effort in tests.
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

test("Job Board persists unreconciled reports and includeReport reconciles idempotently", async () => {
  const harness = createHarness();
  try {
    const first = await harness.manager.submit(request(harness), new AbortController().signal);
    assert.equal(first.task.status, "completed");
    assert.equal(first.task.reconciled, false);
    assert.deepEqual(harness.manager.board().unreconciled.map((item) => item.taskId), [first.task.taskId]);

    const metadata = harness.manager.status(first.task.taskId.slice(0, 8));
    assert.equal(metadata.reconciled, false);
    assert.equal(metadata.report, undefined);

    const restored = new TaskManager({
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: successfulRunner(harness.calls),
    });
    harness.manager = restored;
    assert.deepEqual(restored.board().unreconciled.map((item) => item.taskId), [first.task.taskId]);

    const consumed = restored.status(first.task.taskId.slice(0, 8), true);
    assert.equal(consumed.report, "complete report 1");
    assert.equal(consumed.reconciled, true);
    const reconciledAt = consumed.reconciledAt;
    assert.ok(reconciledAt);
    assert.equal(restored.board().unreconciled.length, 0);
    assert.equal(restored.status(first.task.taskId, true).reconciledAt, reconciledAt);
  } finally {
    cleanup(harness);
  }
});

test("duplicate guard suppresses the same unreconciled authorization envelope", async () => {
  const harness = createHarness();
  try {
    const first = await harness.manager.submit(request(harness), new AbortController().signal);
    const duplicate = await harness.manager.submit(
      request(harness, "Inspect the workspace  \r\n"),
      new AbortController().signal,
    );

    assert.equal(duplicate.duplicateSuppressed, true);
    assert.equal(duplicate.task.taskId, first.task.taskId);
    assert.match(duplicate.report, /\[duplicate-spawn suppressed\]/);
    assert.equal(harness.calls.count, 1);
    assert.equal(harness.manager.list().length, 1);

    harness.manager.reconcile(first.task.taskId);
    const afterReconciliation = await harness.manager.submit(request(harness), new AbortController().signal);
    assert.notEqual(afterReconciliation.task.taskId, first.task.taskId);
    assert.equal(harness.calls.count, 2);

    const override = await harness.manager.submit(
      { ...request(harness), allowDuplicate: true },
      new AbortController().signal,
    );
    assert.equal(override.duplicateSuppressed, undefined);
    assert.equal(override.task.duplicateOverride, true);
    assert.equal(harness.calls.count, 3);
  } finally {
    cleanup(harness);
  }
});

test("duplicate guard does not suppress changed task text or authorization roots", async () => {
  const harness = createHarness();
  try {
    await harness.manager.submit(request(harness), new AbortController().signal, {
      allowedReadRoots: [harness.workspace],
    });
    await harness.manager.submit(request(harness, "Inspect the workspace and tests"), new AbortController().signal, {
      allowedReadRoots: [harness.workspace],
    });
    await harness.manager.submit(request(harness), new AbortController().signal, {
      allowedReadRoots: [harness.workspace, harness.extraRoot],
    });

    assert.equal(harness.calls.count, 3);
    assert.equal(harness.manager.list().length, 3);
  } finally {
    cleanup(harness);
  }
});

test("duplicate matching is scoped to one parent session", async () => {
  const harness = createHarness();
  try {
    const first = await harness.manager.submit(request(harness), new AbortController().signal);
    const otherParent = new TaskManager({
      parentSessionPath: join(harness.root, "other-parent.jsonl"),
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: successfulRunner(harness.calls),
    });
    const second = await otherParent.submit(request(harness), new AbortController().signal);

    assert.notEqual(second.task.taskId, first.task.taskId);
    assert.equal(second.duplicateSuppressed, undefined);
    assert.equal(harness.calls.count, 2);
  } finally {
    cleanup(harness);
  }
});

test("legacy terminal records migrate as reconciled while recovered active work is unreconciled", () => {
  const harness = createHarness();
  try {
    const now = new Date().toISOString();
    const base = {
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      role: "explorer" as const,
      prompt: "legacy",
      createdAt: now,
      updatedAt: now,
      attemptNumber: 0,
      attempts: [],
      timeoutSeconds: 60,
      authorizedPaths: [],
    };
    harness.store.seed({
      ...base,
      taskId: "legacy-completed",
      taskTitle: "legacy completed",
      status: "completed",
      finishedAt: now,
    });
    harness.store.seed({
      ...base,
      taskId: "legacy-running",
      taskTitle: "legacy running",
      status: "running",
    });

    const restored = new TaskManager({
      parentSessionPath: harness.parentSessionPath,
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: successfulRunner(harness.calls),
    });
    harness.manager = restored;

    assert.equal(restored.get("legacy-completed")?.reconciled, true);
    assert.equal(restored.get("legacy-running")?.status, "orphaned");
    assert.equal(restored.get("legacy-running")?.reconciled, false);
    assert.deepEqual(restored.board().unreconciled.map((item) => item.taskId), ["legacy-running"]);
  } finally {
    cleanup(harness);
  }
});

test("Job Board exposes active state without creating another task", async () => {
  const harness = createHarness();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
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
        report: "active task complete",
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

  let pending: Promise<unknown> | undefined;
  try {
    pending = harness.manager.submit(request(harness), new AbortController().signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeCount = harness.manager.list().length;
    const board = harness.manager.board();
    assert.equal(board.active.length, 1);
    assert.equal(board.active[0].status, "running");
    assert.equal(harness.manager.status(board.active[0].taskId).status, "running");
    assert.equal(harness.manager.list().length, beforeCount);
    release?.();
    await pending;
  } finally {
    release?.();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

test("terminal failure report explains duplicate-safe re-dispatch", async () => {
  const harness = createHarness();
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: "",
        stderr: "provider failed",
        exitCode: 1,
        cancelled: false,
        infraFailure: true,
        retryable: false,
        failureKind: "process_error",
        promptAccepted: true,
        error: "provider failed",
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const result = await harness.manager.submit(request(harness), new AbortController().signal);
    assert.equal(result.task.status, "failed");
    assert.match(result.report, /identical unreconciled re-dispatch will be suppressed/);
    assert.match(result.report, /use allowDuplicate only when an external failure has been fixed/);
  } finally {
    cleanup(harness);
  }
});
