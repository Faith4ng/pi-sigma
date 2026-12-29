import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import type { ChildRunResult, PersistedState, TaskRecord } from "../../runtime/modules/subagent/types.ts";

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

test("sendMessage is rejected in the settling window while the task is still running", async (t) => {
  const root = tempDir("pi-sigma-settling-window-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);

  let signalChannelReady!: () => void;
  let signalSettle!: () => void;
  let signalSettlingEntered!: () => void;
  let signalFinish!: () => void;
  const channelReady = new Promise<void>((resolve) => { signalChannelReady = resolve; });
  const settle = new Promise<void>((resolve) => { signalSettle = resolve; });
  const settlingEntered = new Promise<void>((resolve) => { signalSettlingEntered = resolve; });
  const finish = new Promise<void>((resolve) => { signalFinish = resolve; });
  let sends = 0;

  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    runChild: async (options): Promise<ChildRunResult> => {
      const now = new Date().toISOString();
      options.onStarted?.(undefined, join(sessionDir, `${options.sessionId}.jsonl`));
      options.onFollowUpReady?.(async () => {
        sends += 1;
        return { requestId: `settling-probe-${sends}`, queued: true, ackedAt: new Date().toISOString() };
      });
      signalChannelReady();
      await settle;
      // Same order as pane-runner's finally: the follow-up channel closes before the run result resolves.
      options.onFollowUpClosed?.();
      signalSettlingEntered();
      await finish;
      return {
        sessionId: options.sessionId,
        sessionPath: join(sessionDir, `${options.sessionId}.jsonl`),
        report: "settled report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: new Date().toISOString(),
      };
    },
  });
  t.after(() => {
    manager.disposeWatch();
    for (const task of store.list()) {
      if (!task.scratchRoot) continue;
      try { removeTaskScratchRoot(task.scratchRoot); } catch { /* best effort cleanup */ }
    }
  });

  const { task } = manager.spawn({ role: "explorer", task: "settling window probe", workspaceRoot: workspace, authorizedPaths: [] });
  await channelReady;
  const before = await manager.sendMessage(task.taskId, "before settling");
  assert.equal(before.queued, true, "follow-up works while the channel is open");

  const terminal = manager.awaitTerminal(task.taskId, new AbortController().signal);
  signalSettle();
  await settlingEntered;

  assert.equal(manager.get(task.taskId)?.status, "running", "the task is still running while the channel has closed");
  await assert.rejects(
    manager.sendMessage(task.taskId, "during settling"),
    /no active child follow-up channel; its attempt may be starting, retrying, or settling/,
  );

  signalFinish();
  const completed = await terminal;
  assert.ok(completed);
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.report, "settled report");
  await assert.rejects(manager.sendMessage(task.taskId, "after settling"), /is completed/);
});
