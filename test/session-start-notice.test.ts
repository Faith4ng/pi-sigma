import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tempDir, test } from "./temp-dir.ts";
import registerPiSigma from "../index.ts";
import { hostState } from "../runtime/sigma/host-runtime.ts";
import { FileLease } from "../runtime/sigma/file-lease.ts";
import { sigmaStateDir } from "../runtime/modules/subagent/storage.ts";
import { createBuildDir, taskRoot, writeBuildJson } from "../runtime/modules/job/store.ts";
import { saveForReload } from "../runtime/modules/job/subscriptions.ts";

function api() {
  const handlers = new Map<string, Function[]>();
  const pi: any = {
    events: { on() {} },
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool() {}, registerCommand() {}, registerMessageRenderer() {},
    appendEntry() {}, getSessionName: () => "fixture", sendMessage() {},
    getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => "off",
  };
  return {
    pi,
    async emit(name: string, event: any, ctx?: any) {
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
  };
}

function parentFixture(t: TestContext) {
  const root = tempDir("sigma-start-"), parent = join(root, "parent.jsonl");
  const previous = new Map(["HERDR_ENV", "HERDR_SOCKET_PATH", "PI_SIGMA_TMP_ROOT", "XDG_STATE_HOME"].map((key) => [key, process.env[key]]));
  process.env.HERDR_ENV = "0";
  delete process.env.HERDR_SOCKET_PATH;
  process.env.PI_SIGMA_TMP_ROOT = root;
  process.env.XDG_STATE_HOME = root;
  const runtimes = hostState(`runtimes:${join(import.meta.dirname, "..", "runtime")}`, () => new Map<string, any>());
  const notices: Array<{ message: string; level?: string }> = [];
  const ctx: any = {
    cwd: root,
    hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    ui: {
      notify(message: string, level?: string) { notices.push({ message, level }); },
      setStatus() {},
    },
    sessionManager: {
      getSessionId: () => "fixture-parent",
      getSessionFile: () => parent,
      getSessionDir: () => join(root, "sessions"),
      getEntries: () => [],
    },
  };
  const extension = api();
  registerPiSigma(extension.pi);
  t.after(() => {
    const entry = runtimes.get(parent);
    entry?.manager.disposeWatch();
    entry?.manager.releaseOwnership();
    runtimes.delete(parent);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const state = sigmaStateDir(root);
    if (existsSync(state)) rmdirSync(state);
  });

  return { root, parent, extension, ctx, notices, runtimes };
}

test("a parent-session lease conflict at session_start becomes a warning notice", async (t) => {
  const { root, parent, extension, ctx, notices, runtimes } = parentFixture(t);
  const lease = FileLease.acquire("parent session", parent, root);
  t.after(() => lease.release());
  await assert.doesNotReject(() => extension.emit("session_start", {}, ctx));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].message, /already in use by another Pi process/);
  assert.match(notices[0].message, new RegExp(`\\(PID ${process.pid}\\)`));
  assert.doesNotMatch(notices[0].message, /at FileLease|\.ts:/);
  assert.equal(runtimes.has(parent), false);

  // Once the other owner releases the session, a later session_start recovers.
  lease.release();
  await extension.emit("session_start", {}, ctx);
  assert.equal(notices.length, 1);
  assert.equal(runtimes.has(parent), true);
});

test("the package entry delivers a failed job from the reload gap to its parent exactly once", async (t) => {
  if (process.platform !== "linux") return t.skip("the production job registry requires Linux");
  const { root, parent, extension, ctx, notices } = parentFixture(t);
  const owner = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: parent };
  const id = randomUUID(), dir = createBuildDir(taskRoot("job"), id);
  writeBuildJson(dir, "job.json", { version: 1, kind: "job", id, owner, cwd: root, title: "fixture", deadlineAt: Date.now() + 30_000 });
  writeBuildJson(dir, "result.json", { outcome: "failed", finishedAt: Date.now(), exitCode: 2, signal: null, logSaved: false });
  saveForReload("job", { owner, generation: 1, eligible: true, pending: new Map(),
    watching: new Map([[id, { generation: 1, continueAfter: true }]]) });
  const pushes: any[] = [];
  extension.pi.sendMessage = (message: any, options: any) => { pushes.push({ message, options }); };
  t.after(() => extension.emit("session_shutdown", { reason: "reload" }, ctx));
  await extension.emit("session_start", { reason: "reload" }, ctx);
  await nextTurn();
  await extension.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.ok(notices[0].message.includes(id));
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0].options, { triggerTurn: true, deliverAs: "followUp" });
  assert.ok(pushes[0].message.content.includes(id));
  assert.match(pushes[0].message.content, /· failed · fixture\nExit: 2/);
});
