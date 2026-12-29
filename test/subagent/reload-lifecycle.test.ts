import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tempDir, test } from "../temp-dir.ts";
import registerPiSigma from "../../runtime/main.ts";
import { hostState } from "../../runtime/sigma/host-runtime.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { StateStore } from "../../runtime/modules/subagent/storage.ts";
import { BlockedWaitNotifier } from "../../runtime/modules/subagent/push-notify.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import type { ChildRunOptions, ChildRunResult, TaskRecord } from "../../runtime/modules/subagent/types.ts";
import { PARENT_STOP_CUSTOM_TYPE, parentStoppedFromSession } from "../../runtime/modules/subagent/parent-push-policy.ts";

function api(entries: any[] = []) {
  const handlers = new Map<string, Function[]>(), tools = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    events: { on() {} },
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {},
    appendEntry(customType: string, data: any) { entries.push({ type: "custom", customType, data }); }, getSessionName: () => "fixture",
    sendMessage(message: any, options: any) { messages.push({ message, options }); },
  };
  return { pi, tools, messages,
    async emit(name: string, event: any, ctx?: any) { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: Parameters<Parameters<typeof test>[1]>[0]) {
  const root = tempDir("sigma-reload-integration-"), parent = join(root, "parent.jsonl");
  mkdirSync(join(root, "sessions"));
  // No real Herdr or user state: the extension receives an already-running
  // injected supervisor, exactly like a generation created before /reload.
  const previous = new Map(["HERDR_ENV", "HERDR_SOCKET_PATH", "PI_SIGMA_TMP_ROOT"].map((key) => [key, process.env[key]]));
  process.env.HERDR_ENV = "0"; delete process.env.HERDR_SOCKET_PATH; process.env.PI_SIGMA_TMP_ROOT = root;
  const store = Object.assign(Object.create(StateStore.prototype), {
    dir: join(root, "state"), path: join(root, "state", "tasks.json"), legacyDir: join(root, "legacy"),
  }) as StateStore;
  const entered = deferred<ChildRunOptions>(), finish = deferred<void>();
  let runs = 0;
  const followUps: string[] = [];
  const manager = new TaskManager({ store, parentSessionPath: parent, parentCwd: root, sessionDir: join(root, "sessions"),
    runChild: async (options): Promise<ChildRunResult> => {
      runs++;
      options.onFollowUpReady?.(async (message) => {
        followUps.push(message);
        return { requestId: "fixture-followup", queued: true, ackedAt: new Date().toISOString() };
      });
      entered.resolve(options); await finish.promise;
      return { sessionId: options.sessionId, report: "report after reload", stderr: "", exitCode: options.signal.aborted ? 130 : 0,
        cancelled: options.signal.aborted, infraFailure: false, retryable: false, promptAccepted: true,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() };
    },
  });
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "../..", "runtime")}`, () => new Map<string, any>());
  runtimes.set(parent, { key: parent, manager, store, blockedNotifier: new BlockedWaitNotifier(() => {}), delivered: new Set() });
  const entries: any[] = [];
  const ctx: any = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => parent, getSessionFile: () => parent, getSessionDir: () => join(root, "sessions"), getEntries: () => entries } };
  t.after(async () => {
    finish.resolve(); await nextTurn(); manager.disposeWatch(); manager.releaseOwnership(); runtimes.delete(parent);
    for (const task of manager.list()) if (task.scratchRoot) removeTaskScratchRoot(task.scratchRoot);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const spawned = manager.spawn({ role: "explorer", task: "reload fixture", workspaceRoot: root });
  return { root, parent, manager, entered, finish, ctx, spawned, followUps, runs: () => runs, runtimes, entries };
}

test("parent stop decisions persist once and only a real user turn clears them", async (t) => {
  const h = fixture(t), extension = api(h.entries);
  await h.entered.promise;
  registerPiSigma(extension.pi); await extension.emit("session_start", {}, h.ctx);
  await extension.emit("agent_settled", { aborted: true }, h.ctx);
  await extension.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } }, h.ctx);
  assert.equal(h.entries.filter((entry) => entry.customType === PARENT_STOP_CUSTOM_TYPE).length, 1);
  assert.equal(parentStoppedFromSession(h.ctx.sessionManager), true);
  await extension.emit("before_agent_start", { messageType: "custom" }, h.ctx);
  assert.equal(parentStoppedFromSession(h.ctx.sessionManager), true);
  await extension.emit("before_agent_start", { messageType: "user" }, h.ctx);
  assert.equal(parentStoppedFromSession(h.ctx.sessionManager), false);
  assert.equal(h.entries.length, 2);
  await extension.emit("session_shutdown", { reason: "reload" }, h.ctx);
});

test("extension reload preserves the live supervisor, follow-up channel, report and parent's abort latch", async (t) => {
  const h = fixture(t), original = api();
  const child = await h.entered.promise;
  registerPiSigma(original.pi);
  await original.emit("session_start", {}, h.ctx); await nextTurn();
  await original.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } }, h.ctx);
  await original.emit("session_shutdown", { reason: "reload" }, h.ctx);
  const replacement = api(); registerPiSigma(replacement.pi);
  await replacement.emit("session_start", {}, h.ctx); await nextTurn();
  assert.equal(h.runtimes.get(h.parent).manager, h.manager);
  assert.equal(child.signal.aborted, false, "reload is not cancel");
  const delivered = await replacement.tools.get("subagent_message").execute("tool", {
    taskId: h.spawned.task.taskId, message: "additional fixture context",
  }, undefined, undefined, h.ctx);
  assert.equal(delivered.details.queued, true);
  assert.deepEqual(h.followUps, ["additional fixture context"]);
  h.finish.resolve(); await h.manager.awaitTerminal(h.spawned.task.taskId, new AbortController().signal); await nextTurn();
  assert.equal(h.runs(), 1, "rebind never dispatches a duplicate child");
  assert.equal(original.messages.length, 0, "retired generation cannot send through its stale API");
  assert.equal(replacement.messages.length, 1);
  assert.match(replacement.messages[0].message.content, /report after reload/);
  assert.equal(replacement.messages[0].options.triggerTurn, false, "reload and late report cannot restart the aborted parent");
  await replacement.emit("session_start", {}, h.ctx); await nextTurn();
  assert.equal(replacement.messages.length, 1, "same-generation rebind does not redeliver");
  await replacement.emit("session_shutdown", { reason: "reload" }, h.ctx);
  const third = api(); registerPiSigma(third.pi);
  await third.emit("session_start", {}, h.ctx); await nextTurn();
  assert.equal(third.messages.length, 0, "report delivery survives another module generation");
  await third.emit("session_shutdown", { reason: "reload" }, h.ctx);
});

test("after reload cancel still aborts the original controller, not an invented PID-only owner", async (t) => {
  const h = fixture(t), child = await h.entered.promise;
  const first = api(); registerPiSigma(first.pi);
  await first.emit("session_start", {}, h.ctx);
  await first.emit("session_shutdown", { reason: "reload" }, h.ctx);
  const second = api(); registerPiSigma(second.pi);
  await second.emit("session_start", {}, h.ctx);
  await h.runtimes.get(h.parent).manager.cancel(h.spawned.task.taskId);
  assert.equal(child.signal.aborted, true);
  h.finish.resolve(); await h.manager.awaitTerminal(h.spawned.task.taskId, new AbortController().signal); await nextTurn();
  assert.equal(h.runs(), 1);
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].options.triggerTurn, false, "cancelled results do not restart work");
  await second.emit("session_shutdown", { reason: "reload" }, h.ctx);
});

for (const mode of ["includeReport", "collect"] as const) {
  test(`${mode} during cancellation leaves one final push with no automatic turn`, async (t) => {
    const h = fixture(t), extension = api();
    await h.entered.promise;
    registerPiSigma(extension.pi);
    await extension.emit("session_start", {}, h.ctx);
    const id = h.spawned.task.taskId;
    await h.manager.cancel(id);
    const params = mode === "collect" ? { collect: [] } : { taskId: id, includeReport: true };
    const read = await extension.tools.get("subagent_status").execute("tool", params, undefined, undefined, h.ctx);
    if (mode === "collect") {
      assert.deepEqual(read.details.unfinished, [id]);
      assert.equal(read.details.board.unreconciled[0].settling, true);
      assert.doesNotMatch(read.content[0].text, /NOT cancelled/);
    } else {
      assert.equal(read.details.report, undefined);
      assert.equal(read.details.reconciled, false);
    }
    assert.equal(extension.messages.length, 0);
    h.finish.resolve();
    await h.manager.awaitTerminal(id, new AbortController().signal);
    await nextTurn();
    assert.equal(extension.messages.length, 1);
    assert.match(extension.messages[0].message.content, /report after reload/);
    assert.equal(extension.messages[0].options.triggerTurn, false);
    await extension.emit("session_shutdown", { reason: "reload" }, h.ctx);
  });

  test(`${mode} consumes a terminal report before its pending push, including across reload`, async (t) => {
    const h = fixture(t), extension = api(), gate = deferred<void>();
    const awaitTerminal = h.manager.awaitTerminal.bind(h.manager);
    h.manager.awaitTerminal = async (...args) => {
      const result = await awaitTerminal(...args); await gate.promise; return result;
    };
    t.after(() => gate.resolve());
    await h.entered.promise;
    registerPiSigma(extension.pi); await extension.emit("session_start", {}, h.ctx);
    h.finish.resolve(); await awaitTerminal(h.spawned.task.taskId, new AbortController().signal);
    const params = mode === "collect" ? { collect: [h.spawned.task.taskId] }
      : { taskId: h.spawned.task.taskId, includeReport: true };
    await extension.tools.get("subagent_status").execute("tool", params, undefined, undefined, h.ctx);
    assert.equal(h.manager.get(h.spawned.task.taskId)?.reconciled, true);
    gate.resolve(); await nextTurn();
    assert.equal(extension.messages.length, 0, "the pending callback sees the actual consumption state");
    await extension.emit("session_shutdown", { reason: "reload" }, h.ctx);
    const replacement = api(); registerPiSigma(replacement.pi);
    await replacement.emit("session_start", {}, h.ctx); await nextTurn();
    assert.equal(replacement.messages.length, 0);
    await replacement.emit("session_shutdown", { reason: "reload" }, h.ctx);
  });
}

test("includeReport while a child is running does not consume its future report", async (t) => {
  const h = fixture(t), extension = api();
  await h.entered.promise;
  registerPiSigma(extension.pi); await extension.emit("session_start", {}, h.ctx);
  const status = await extension.tools.get("subagent_status").execute("tool", {
    taskId: h.spawned.task.taskId, includeReport: true,
  }, undefined, undefined, h.ctx);
  assert.equal(status.details.status, "running");
  assert.equal(h.manager.get(h.spawned.task.taskId)?.reconciled, false);
  h.finish.resolve(); await h.manager.awaitTerminal(h.spawned.task.taskId, new AbortController().signal); await nextTurn();
  assert.equal(extension.messages.length, 1);
  assert.match(extension.messages[0].message.content, /report after reload/);
  await extension.emit("session_shutdown", { reason: "reload" }, h.ctx);
});

test("a cold extension restores persisted abort before attaching an unreconciled result", async (t) => {
  const root = tempDir("sigma-cold-parent-stop-"), parent = join(root, "parent.jsonl");
  const previous = new Map(["HERDR_ENV", "HERDR_SOCKET_PATH", "PI_SIGMA_TMP_ROOT"].map((key) => [key, process.env[key]]));
  process.env.HERDR_ENV = "0"; delete process.env.HERDR_SOCKET_PATH; process.env.PI_SIGMA_TMP_ROOT = root;
  const store = new StateStore(root), reportPath = join(root, "report.md");
  writeFileSync(reportPath, "preserved report");
  const now = new Date().toISOString();
  store.upsert({ taskId: "cold-task", parentSessionPath: parent, parentCwd: root, role: "explorer", taskTitle: "fixture",
    prompt: "fixture", status: "completed", createdAt: now, updatedAt: now, finishedAt: now, attemptNumber: 0,
    attempts: [], timeoutSeconds: 60, authorizedPaths: [], reconciled: false, reportPath } satisfies TaskRecord);
  const entries = [{ type: "custom", customType: PARENT_STOP_CUSTOM_TYPE, data: { version: 1, ownerSessionId: "cold-parent", stopped: true } }];
  const extension = api(entries);
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "../..", "runtime")}`, () => new Map<string, any>());
  t.after(async () => {
    await extension.emit("session_shutdown", { reason: "reload" });
    runtimes.get(parent)?.manager.releaseOwnership(); runtimes.delete(parent);
    rmSync(store.dir, { recursive: true, force: true });
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  registerPiSigma(extension.pi);
  const ctx: any = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} }, sessionManager: {
    getSessionId: () => "cold-parent", getSessionFile: () => parent, getSessionDir: () => root, getEntries: () => entries,
  } };
  await extension.emit("session_start", {}, ctx); await nextTurn();
  assert.equal(extension.messages.length, 1);
  assert.match(extension.messages[0].message.content, /preserved report/);
  assert.equal(extension.messages[0].options.triggerTurn, false, "a process restart must not undo abort");
});
