import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tempDir, test } from "./temp-dir.ts";
import registerPiSigma from "../runtime/main.ts";
import { hostState } from "../runtime/host-runtime.ts";
import { TaskManager } from "../runtime/task-manager.ts";
import { StateStore } from "../runtime/storage.ts";
import { BlockedWaitNotifier } from "../runtime/push-notify.ts";
import { removeTaskScratchRoot } from "../runtime/path-policy.ts";
import type { ChildRunOptions, ChildRunResult } from "../runtime/types.ts";

function api() {
  const handlers = new Map<string, Function[]>(), tools = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, appendEntry() {}, getSessionName: () => "fixture",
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
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "..", "runtime")}`, () => new Map<string, any>());
  runtimes.set(parent, { key: parent, manager, store, blockedNotifier: new BlockedWaitNotifier(() => {}), delivered: new Set() });
  const ctx: any = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} },
    sessionManager: { getSessionFile: () => parent, getSessionDir: () => join(root, "sessions"), getEntries: () => [] } };
  t.after(async () => {
    finish.resolve(); await nextTurn(); manager.disposeWatch(); manager.releaseOwnership(); runtimes.delete(parent);
    for (const task of manager.list()) if (task.scratchRoot) removeTaskScratchRoot(task.scratchRoot);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const spawned = manager.spawn({ role: "explorer", task: "reload fixture", workspaceRoot: root });
  return { root, parent, manager, entered, finish, ctx, spawned, followUps, runs: () => runs, runtimes };
}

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
