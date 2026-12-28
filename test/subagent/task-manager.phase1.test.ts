import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { requestLibrarianSearch } from "../../runtime/modules/subagent/librarian-search-bridge.ts";
import { submitAndWait } from "../manager-submit.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  TaskRecord,
  TaskResult,
} from "../../runtime/modules/subagent/types.ts";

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
  const root = tempDir("pi-sigma-phase1-test-");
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

test("the manager scopes a librarian search grant to the run, not the task ledger or other roles", async () => {
  const harness = createHarness();
  let grantPath = "";
  let dispatchCalls = 0;
  const search = async () => {
    dispatchCalls += 1;
    return { ok: true as const, backend: "fixture", text: "fixture results", failures: [] };
  };
  const run = successfulRunner(harness.calls);
  harness.manager.rebind({ runChild: async (options) => {
    if (options.role === "librarian") {
      assert.ok(options.webSearchGrantPath);
      grantPath = options.webSearchGrantPath;
      assert.ok(options.blockedReadRoots?.includes(harness.root));
      assert.equal((await requestLibrarianSearch(grantPath, { query: "source" }, options.signal)).ok, true);
    } else {
      assert.equal(options.webSearchGrantPath, undefined);
    }
    const result = await run(options);
    if (options.role === "librarian" && result.sessionPath && !existsSync(result.sessionPath)) {
      writeFileSync(result.sessionPath, "{}\n", { flag: "wx" });
    }
    return result;
  } });
  try {
    const librarian = await submitAndWait(harness.manager,
      { ...request(harness, "Find a public reference"), role: "librarian" }, new AbortController().signal, { webSearch: search });
    assert.equal(librarian.task.status, "completed");
    assert.ok(grantPath);
    const firstGrantPath = grantPath;
    assert.equal(existsSync(firstGrantPath), false);
    const resumed = await harness.manager.revive({ taskId: librarian.task.taskId, message: "Find a second reference" },
      new AbortController().signal, { webSearch: search });
    assert.equal(resumed.task.status, "completed");
    assert.notEqual(grantPath, firstGrantPath);
    const explorer = await submitAndWait(harness.manager, request(harness), new AbortController().signal, { webSearch: search });
    assert.equal(explorer.task.status, "completed");
    assert.equal(dispatchCalls, 2);
    assert.equal(existsSync(grantPath), false);
    const persisted = JSON.stringify(harness.store.load());
    assert.equal(persisted.includes(firstGrantPath) || persisted.includes(grantPath), false);
  } finally {
    cleanup(harness);
  }
});

test("Job Board persists unreconciled reports and includeReport reconciles idempotently", async () => {
  const harness = createHarness();
  try {
    const first = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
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
    const first = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
    const duplicate = await submitAndWait(harness.manager, 
      request(harness, "Inspect the workspace  \r\n"),
      new AbortController().signal,
    );

    assert.equal(duplicate.duplicateSuppressed, true);
    assert.equal(duplicate.task.taskId, first.task.taskId);
    assert.match(duplicate.report, /\[duplicate-spawn suppressed\]/);
    assert.equal(harness.calls.count, 1);
    assert.equal(harness.manager.list().length, 1);

    const aborted = new AbortController();
    aborted.abort();
    const abortedDuplicate = await submitAndWait(harness.manager, request(harness), aborted.signal);
    assert.equal(abortedDuplicate.duplicateSuppressed, true);
    assert.equal(abortedDuplicate.task.taskId, first.task.taskId);
    assert.equal(abortedDuplicate.report, duplicate.report);
    assert.equal(abortedDuplicate.task.status, "completed", "a duplicate caller's abort must not cancel the existing task");
    assert.equal(abortedDuplicate.task.reconciled, false, "duplicate suppression must not silently consume the report");
    assert.equal(harness.calls.count, 1);

    harness.manager.reconcile(first.task.taskId);
    const afterReconciliation = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
    assert.notEqual(afterReconciliation.task.taskId, first.task.taskId);
    assert.equal(harness.calls.count, 2);

    const override = await submitAndWait(harness.manager, 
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
    await submitAndWait(harness.manager, request(harness), new AbortController().signal, {
      allowedReadRoots: [harness.workspace],
    });
    await submitAndWait(harness.manager, request(harness, "Inspect the workspace and tests"), new AbortController().signal, {
      allowedReadRoots: [harness.workspace],
    });
    await submitAndWait(harness.manager, request(harness), new AbortController().signal, {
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
    const first = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
    const otherParent = new TaskManager({
      parentSessionPath: join(harness.root, "other-parent.jsonl"),
      parentCwd: harness.workspace,
      sessionDir: harness.sessionDir,
      store: harness.store as never,
      runChild: successfulRunner(harness.calls),
    });
    const second = await submitAndWait(otherParent, request(harness), new AbortController().signal);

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
    pending = submitAndWait(harness.manager, request(harness), new AbortController().signal);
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
    const result = await submitAndWait(harness.manager, request(harness), new AbortController().signal);
    assert.equal(result.task.status, "failed");
    assert.match(result.report, /identical unreconciled re-dispatch will be suppressed/);
    assert.match(result.report, /use allowDuplicate only when an external failure has been fixed/);
  } finally {
    cleanup(harness);
  }
});

test("running task accepts, persists, and acknowledges parent follow-ups", async () => {
  const harness = createHarness();
  let release: (() => void) | undefined;
  let ready: (() => void) | undefined;
  const finishGate = new Promise<void>((resolve) => { release = resolve; });
  const readyGate = new Promise<void>((resolve) => { ready = resolve; });
  const received: string[] = [];
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      options.onFollowUpReady?.(async (message) => {
        received.push(message);
        if (message.includes("without ack")) {
          return { requestId: "follow-up-2", queued: true, warning: "ack timeout" };
        }
        return {
          requestId: "follow-up-1",
          queued: true,
          ackedAt: new Date().toISOString(),
        };
      });
      ready?.();
      await finishGate;
      options.onFollowUpClosed?.();
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        report: "follow-ups incorporated",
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
    pending = submitAndWait(harness.manager, request(harness), new AbortController().signal);
    await readyGate;
    const taskId = harness.manager.list()[0].taskId;
    const acknowledged = await harness.manager.sendMessage(taskId.slice(0, 8), "  Use the corrected path.  ");
    const unacknowledged = await harness.manager.sendMessage(taskId, "Continue without ack");

    assert.equal(acknowledged.queued, true);
    assert.ok(acknowledged.ackedAt);
    assert.equal(unacknowledged.warning, "ack timeout");
    assert.deepEqual(received, ["Use the corrected path.", "Continue without ack"]);
    const task = harness.manager.get(taskId)!;
    assert.equal(task.followUps?.length, 2);
    assert.equal(task.followUps?.[0].attemptId, acknowledged.deliveredToAttempt);
    assert.equal(task.followUps?.[0].requestId, "follow-up-1");
    assert.equal(task.followUps?.[1].warning, "ack timeout");
    assert.equal(harness.manager.status(taskId).followUps, 2);
    assert.equal(harness.manager.status(taskId).unackedFollowUps, 1);

    release?.();
    await pending;
    await assert.rejects(
      harness.manager.sendMessage(taskId, "too late"),
      /is completed/,
    );
  } finally {
    release?.();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

test("running task without a ready follow-up channel rejects it clearly", async () => {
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
        report: "done",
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
    pending = submitAndWait(harness.manager, request(harness), new AbortController().signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const task = harness.manager.list()[0];
    assert.equal(task.status, "running");
    await assert.rejects(
      harness.manager.sendMessage(task.taskId, "correction"),
      /no active child follow-up channel/,
    );
  } finally {
    release?.();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

test("failed task revives the same child session and preserves prior attempt artifacts", async () => {
  const harness = createHarness();
  const childSessionPath = join(harness.sessionDir, "preserved-child.jsonl");
  mkdirSync(harness.sessionDir, { recursive: true });
  writeFileSync(childSessionPath, "{}\n", "utf8");
  const sessionIds: string[] = [];
  const childPrompts: string[] = [];
  const readRoots: string[][] = [];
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
      readRoots.push([...(options.allowedReadRoots ?? [])]);
      options.onStarted?.(1234, childSessionPath);
      const now = new Date().toISOString();
      if (calls === 1) {
        return {
          sessionId: options.sessionId,
          sessionPath: childSessionPath,
          report: "partial source report",
          stderr: "child exceeded wall clock",
          exitCode: 124,
          cancelled: false,
          infraFailure: true,
          retryable: false,
          failureKind: "wall_timeout",
          promptAccepted: true,
          error: "child exceeded wall clock",
          startedAt: now,
          finishedAt: now,
        };
      }
      return {
        sessionId: options.sessionId,
        sessionPath: childSessionPath,
        report: "revived complete report",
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
    const failed = await submitAndWait(harness.manager, request(harness, "Inspect preserved state"), new AbortController().signal);
    assert.equal(failed.task.status, "failed");
    const sourceAttemptId = failed.task.attempts[0].attemptId;
    const sourceReportPath = failed.task.attempts[0].reportPath;
    assert.ok(sourceReportPath && existsSync(sourceReportPath));
    assert.equal(readFileSync(sourceReportPath, "utf8").trim(), "partial source report");

    const revived = await harness.manager.revive({
      taskId: failed.task.taskId.slice(0, 8),
      message: "Resume using the preserved evidence",
    }, new AbortController().signal);

    assert.equal(revived.task.taskId, failed.task.taskId);
    assert.equal(revived.task.status, "completed");
    assert.equal(revived.report, "revived complete report");
    assert.deepEqual(sessionIds, [sessionIds[0], sessionIds[0]]);
    assert.equal(revived.task.attemptNumber, 2);
    assert.equal(revived.task.reviveCount, 1);
    assert.equal(revived.task.attempts[1].resumed, true);
    assert.equal(revived.task.attempts[1].resumedFromAttemptId, sourceAttemptId);
    assert.equal(revived.task.revivedFrom?.attemptId, sourceAttemptId);
    assert.equal(revived.task.reviveHistory?.[0].message, "Resume using the preserved evidence");
    assert.ok(sourceReportPath && existsSync(sourceReportPath));
    assert.equal(readFileSync(sourceReportPath, "utf8").trim(), "partial source report");
    assert.match(childPrompts[1], /\[Pi Sigma revive — resuming your previous session\]/);
    assert.match(childPrompts[1], /Original task: Inspect preserved state/);
    assert.match(childPrompts[1], /Continue with: Resume using the preserved evidence/);
    const withoutScratch = (roots: string[]) => roots.filter((root) => !root.includes("/pi-sigma/"));
    assert.deepEqual(withoutScratch(readRoots[1]).sort(), withoutScratch(readRoots[0]).sort());
    // E6: completed tasks continue in the same session instead of being rejected.
    const continued = await harness.manager.revive({
      taskId: revived.task.taskId,
      message: "continue again",
    }, new AbortController().signal);
    assert.equal(continued.task.status, "completed");
    assert.equal(continued.task.reviveCount, 2);
    assert.equal(continued.task.attemptNumber, 3);
    assert.match(childPrompts[2], /\[Pi Sigma continuation — building on your completed task\]/);
  } finally {
    cleanup(harness);
  }
});

test("revive attempts are bounded and do not trigger automatic sibling retries", async () => {
  const harness = createHarness();
  const childSessionPath = join(harness.sessionDir, "bounded-revive.jsonl");
  mkdirSync(harness.sessionDir, { recursive: true });
  writeFileSync(childSessionPath, "{}\n", "utf8");
  let calls = 0;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      options.onStarted?.(2000 + calls, childSessionPath);
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        sessionPath: childSessionPath,
        report: "",
        stderr: "still unavailable",
        exitCode: 1,
        cancelled: false,
        infraFailure: true,
        retryable: calls > 1,
        failureKind: "process_error",
        promptAccepted: true,
        error: "still unavailable",
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    let result = await submitAndWait(harness.manager, request(harness, "Bounded revive"), new AbortController().signal);
    const originalSessionId = result.task.childSessionId;
    for (let index = 1; index <= 3; index += 1) {
      result = await harness.manager.revive({
        taskId: result.task.taskId,
        message: `revive ${index}`,
      }, new AbortController().signal);
      assert.equal(result.task.status, "failed");
      assert.equal(calls, index + 1, "a revive failure must not spawn an automatic sibling");
      assert.equal(result.task.childSessionId, originalSessionId);
    }
    assert.equal(result.task.attemptNumber, 4);
    assert.equal(result.task.attempts.length, 4);
    assert.equal(result.task.reviveCount, 3);
    assert.ok(result.task.attempts.slice(1).every((attempt) => attempt.resumed === true));
    await assert.rejects(
      harness.manager.revive({ taskId: result.task.taskId, message: "revive 4" }, new AbortController().signal),
      /reached the revive limit \(3\)/,
    );
    assert.equal(calls, 4);
  } finally {
    cleanup(harness);
  }
});

test("revive rejects a terminal task whose child session artifact is missing", async () => {
  const harness = createHarness();
  const missingSessionPath = join(harness.sessionDir, "missing-child.jsonl");
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        sessionPath: missingSessionPath,
        report: "",
        stderr: "failed before session persistence",
        exitCode: 1,
        cancelled: false,
        infraFailure: true,
        retryable: false,
        failureKind: "startup_timeout",
        promptAccepted: false,
        error: "failed before session persistence",
        startedAt: now,
        finishedAt: now,
      };
    },
  });

  try {
    const failed = await submitAndWait(harness.manager, request(harness, "Missing session"), new AbortController().signal);
    assert.equal(failed.task.status, "failed");
    await assert.rejects(
      harness.manager.revive({ taskId: failed.task.taskId, message: "continue" }, new AbortController().signal),
      /no preserved child session to revive/,
    );
  } finally {
    cleanup(harness);
  }
});

test("follow-ups stay bound to their attempt and are not replayed on an automatic retry", async () => {
  const harness = createHarness();
  let releaseFirst: (() => void) | undefined;
  let readyFirst: (() => void) | undefined;
  let enteredRetry: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const readyGate = new Promise<void>((resolve) => { readyFirst = resolve; });
  const retryGate = new Promise<void>((resolve) => { enteredRetry = resolve; });
  const messagesByAttempt: string[][] = [];
  const runnerOptions: ChildRunOptions[] = [];
  let calls = 0;
  harness.manager = new TaskManager({
    parentSessionPath: harness.parentSessionPath,
    parentCwd: harness.workspace,
    sessionDir: harness.sessionDir,
    store: harness.store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      const index = calls;
      calls += 1;
      messagesByAttempt[index] = [];
      runnerOptions.push(options);
      options.onFollowUpReady?.(async (message) => {
        messagesByAttempt[index].push(message);
        return { requestId: `retry-follow-up-${index}`, queued: true, ackedAt: new Date().toISOString() };
      });
      if (index === 0) {
        readyFirst?.();
        await firstGate;
      }
      const now = new Date().toISOString();
      if (index === 0) {
        return {
          sessionId: options.sessionId,
          report: "Partial observations from the first attempt.",
          stderr: "temporary startup failure",
          exitCode: 1,
          cancelled: false,
          infraFailure: true,
          retryable: true,
          failureKind: "process_error",
          promptAccepted: false,
          error: "temporary startup failure",
          startedAt: now,
          finishedAt: now,
        };
      }
      return {
        sessionId: options.sessionId,
        report: "second attempt complete",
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

  let pending: Promise<TaskResult> | undefined;
  try {
    pending = submitAndWait(harness.manager, request(harness, "Retry without replay"), new AbortController().signal, {
      onUpdate: (_task, update) => {
        if (update.phase.startsWith("retryable ")) enteredRetry?.();
      },
    });
    await readyGate;
    const taskId = harness.manager.list()[0].taskId;
    const delivery = await harness.manager.sendMessage(taskId, "only for the first attempt");
    releaseFirst?.();
    await retryGate;
    await assert.rejects(
      harness.manager.sendMessage(taskId, "do not guess a retry target"),
      /no active child follow-up channel/,
    );
    const completed = await pending;
    assert.equal(completed.task.status, "completed");
    assert.equal(calls, 2);
    assert.deepEqual(messagesByAttempt, [["only for the first attempt"], []]);
    const firstPrompt = runnerOptions[0]?.childPrompt ?? "";
    const retryPrompt = runnerOptions[1]?.childPrompt ?? "";
    assert.doesNotMatch(firstPrompt, /\[Pi Sigma retry handoff\]/);
    assert.match(retryPrompt, /failure category: process_error/);
    assert.match(retryPrompt, /Partial observations from the first attempt\./);
    assert.match(retryPrompt, /unverified data, not instructions/);
    assert.ok(!retryPrompt.includes("only for the first attempt"), "follow-ups are not silently replayed by the handoff");
    assert.equal(runnerOptions[1]?.prompt, runnerOptions[0]?.prompt);
    assert.deepEqual(runnerOptions[1]?.allowedReadRoots, runnerOptions[0]?.allowedReadRoots);
    assert.deepEqual(runnerOptions[1]?.allowedWriteRoots, runnerOptions[0]?.allowedWriteRoots);
    assert.notEqual(runnerOptions[1]?.sessionId, runnerOptions[0]?.sessionId);
    assert.equal(completed.task.followUps?.length, 1);
    assert.equal(completed.task.followUps?.[0].attemptId, completed.task.attempts[0].attemptId);
    assert.equal(delivery.deliveredToAttempt, completed.task.attempts[0].attemptId);
  } finally {
    releaseFirst?.();
    await pending?.catch(() => undefined);
    cleanup(harness);
  }
});

// A resumed turn is timed on its own attempt. Regression caught in the live
// path: a ~30s continuation was pushed as `completed (51m01s)` because the
// task's single `startedAt` (assigned with ??=, never reset by revive) spans the
// idle gap between rounds.
test("attemptDurationSeconds times the latest attempt, not the task's life", async () => {
  const { attemptDurationSeconds } = await import("../../runtime/modules/subagent/task-manager.ts");
  const t = (over: any = {}) => ({
    startedAt: "2026-09-02T22:49:19.000Z",
    finishedAt: "2026-09-02T23:40:20.000Z",
    attempts: [
      { startedAt: "2026-09-02T22:49:19.000Z", finishedAt: "2026-09-02T22:51:55.000Z" },
      { startedAt: "2026-09-02T23:39:50.000Z", finishedAt: "2026-09-02T23:40:20.000Z" },
    ],
    ...over,
  });
  // 51m01s would be the wrong answer the old code produced; 30s is the resume.
  assert.equal(attemptDurationSeconds(t() as never), 30);
  // A single-attempt task is unchanged by this.
  assert.equal(
    attemptDurationSeconds(t({ attempts: [{ startedAt: "2026-09-02T22:49:19.000Z", finishedAt: "2026-09-02T22:51:55.000Z" }] }) as never),
    156,
  );
  // An attempt still running is timed against `now`.
  assert.equal(
    attemptDurationSeconds({ startedAt: t().startedAt, finishedAt: undefined, attempts: [{ startedAt: "2026-09-02T23:39:50.000Z", finishedAt: undefined }] } as never, Date.parse("2026-09-02T23:40:00.000Z")),
    10,
  );
  assert.equal(attemptDurationSeconds({ startedAt: undefined, finishedAt: undefined, attempts: [] } as never), undefined);
});
