import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBuildDir, writeBuildJson, type BuildJob, type BuildOwner, type BuildResult, type JobKind } from "../../runtime/modules/job/store.ts";
import { tempDir, test } from "../temp-dir.ts";

const success: BuildResult = { outcome: "succeeded", startedAt: 10, finishedAt: 20, exitCode: 0, signal: null, logSaved: true };

async function fixture(t: TestContext, kind: JobKind) {
  const root = tempDir("sigma-reload-");
  const owner = { sessionId: randomUUID(), sessionFile: join(root, "parent.jsonl") };
  const notices: string[] = [], pushes: string[] = [], launches: string[] = [];
  const events = new EventEmitter();
  let epoch = 0, idle = true, queued = false;
  let hooks: Map<string, (...args: any[]) => void | Promise<void>>;
  let execute: (...args: any[]) => Promise<any>;
  let ctx: any;
  const emit = (name: string, event: object = {}) => hooks.get(name)!(event, ctx);
  const shutdown = (reason = "reload") => emit("session_shutdown", { reason });
  const user = () => emit("message_start", { message: { role: "user" } });
  const settle = () => emit("agent_settled", { aborted: false });

  async function load(reason = "reload", current: BuildOwner = owner) {
    const generation = ++epoch;
    const { registerBuildTasks } = await import(`../../runtime/modules/job/extension.ts?instance=${randomUUID()}`);
    hooks = new Map();
    ctx = {
      hasUI: true, isIdle: () => idle, hasPendingMessages: () => queued,
      sessionManager: { getSessionId: () => current.sessionId, getSessionFile: () => current.sessionFile },
      ui: { notify(text: string) { notices.push(`${generation}: ${text}`); events.emit("notice"); } },
    };
    registerBuildTasks({
      on(name: string, fn: (...args: any[]) => void) { hooks.set(name, fn); },
      registerTool(tool: { execute: typeof execute }) { execute = tool.execute; },
      sendMessage(message: any, options: any) {
        pushes.push(`${generation}: ${message.customType} ${options.triggerTurn} ${message.content}`);
      },
    } as unknown as ExtensionAPI, {
      root: () => root,
      launch: async (_root: string, launchOwner: BuildOwner) => {
        const id = randomUUID(), dir = createBuildDir(root, id);
        const job: BuildJob = {
          id, version: 1, kind, owner: launchOwner, cwd: root, argv: ["true"], title: "fixture",
          createdAt: Date.now(), deadlineAt: Date.now() + 30_000, tmux: "/example/tmux",
          herdr: { binary: "/example/herdr", socket: "/example/herdr.sock", identity: "fixture" },
        };
        writeBuildJson(dir, "job.json", job);
        launches.push(id);
        return { dir, job };
      },
    }, kind);
    await emit("session_start", { reason });
    await nextTurn();
  }
  async function launch(continueAfter = true): Promise<string> {
    const result = await execute("fixture", { action: "start", argv: ["true"], cwd: root, timeoutSeconds: 30, continueAfter }, undefined, undefined, ctx);
    assert.equal(result.isError, false);
    return result.details.status.id;
  }
  const finish = (id: string, result = success) => writeBuildJson(join(root, id), "result.json", result);
  async function finishWhileAttached(id: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const notice = once(events, "notice", { signal: controller.signal });
      finish(id);
      await notice;
    } finally { clearTimeout(timer); }
  }
  await load("startup");
  t.after(() => shutdown("quit"));
  await user();
  return { root, owner, launches, notices, pushes, load, shutdown, launch, finish, finishWhileAttached, user, emit, settle,
    setIdle(value: boolean) { idle = value; }, setQueued(value: boolean) { queued = value; } };
}

for (const kind of ["job", "build"] as const) {
  test(`${kind}: repeated reload reattaches one observer without relaunching or replaying`, async (t) => {
    const f = await fixture(t, kind);
    const id = await f.launch();
    await f.shutdown(); await f.load();
    await f.shutdown(); await f.load();
    await f.finishWhileAttached(id);
    await f.shutdown(); await f.load(); await f.settle();
    assert.deepEqual(f.launches, [id]);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /^3: /);
    assert.equal(f.pushes.length, 1);
    assert.match(f.pushes[0], /^3: sigma-build-result true /);
    assert.ok(f.pushes[0].includes(id));
  });

  test(`${kind}: results written in the reload gap keep original eligibility and opt-out`, async (t) => {
    const f = await fixture(t, kind);
    const old = await f.launch();
    await f.emit("input", { source: "interactive" }); await f.user();
    const silent = await f.launch(false), current = await f.launch();
    await f.shutdown();
    f.finish(old); f.finish(silent); f.finish(current, { ...success, outcome: "failed", exitCode: 17 });
    await f.load();
    assert.equal(f.notices.length, 3);
    assert.equal(f.pushes.length, 1);
    assert.ok(f.pushes[0].includes(current));
    assert.match(f.pushes[0], /Exit: 17/);
    assert.ok(!f.pushes[0].includes(old) && !f.pushes[0].includes(silent));
  });

  test(`${kind}: a pending wakeup survives reload without repeating its notice or interrupting input`, async (t) => {
    const f = await fixture(t, kind);
    f.setIdle(false);
    const id = await f.launch();
    await f.finishWhileAttached(id);
    await f.shutdown(); f.setIdle(true); f.setQueued(true); await f.load();
    assert.equal(f.pushes.length, 0);
    f.setQueued(false); await f.settle(); await f.settle();
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /^1: /);
    assert.equal(f.pushes.length, 1);
    assert.match(f.pushes[0], /^2: sigma-build-result true /);
    assert.ok(f.pushes[0].includes(id));
  });

  test(`${kind}: abort and tree changes still suppress continuation across reload`, async (t) => {
    const f = await fixture(t, kind);
    const aborted = await f.launch();
    await f.emit("agent_settled", { aborted: true });
    await f.shutdown(); f.finish(aborted); await f.load();
    await f.user();
    const changed = await f.launch();
    await f.shutdown(); await f.load();
    await f.emit("session_tree"); await f.finishWhileAttached(changed);
    assert.equal(f.notices.length, 2);
    assert.deepEqual(f.pushes, []);
  });
}

test("a mismatched manifest cannot wake the session or prevent another job from being restored", async (t) => {
  const f = await fixture(t, "job");
  const foreign = await f.launch(), valid = await f.launch();
  await f.shutdown();
  writeBuildJson(join(f.root, foreign), "job.json", {
    version: 1, id: foreign, kind: "job", owner: { ...f.owner, sessionId: randomUUID() },
  });
  f.finish(foreign); f.finish(valid);
  await f.load();
  assert.equal(f.notices.length, 1);
  assert.ok(f.notices[0].includes(valid));
  assert.equal(f.pushes.length, 1);
  assert.ok(!f.pushes[0].includes(foreign));
});

test("only an immediate reload into the same session ID and file can take the handoff", async (t) => {
  const f = await fixture(t, "job");
  for (const [end, start, owner] of [
    ["reload", "reload", { ...f.owner, sessionId: randomUUID() }],
    ["reload", "reload", { ...f.owner, sessionFile: f.owner.sessionFile + ".other" }],
    ["reload", "resume", f.owner], ["quit", "startup", f.owner], ["fork", "fork", f.owner],
  ] as const) {
    await f.user();
    const id = await f.launch();
    await f.shutdown(end); f.finish(id); await f.load(start, owner);
    await f.shutdown(); await f.load(); await f.settle();
  }
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.pushes, []);
});
