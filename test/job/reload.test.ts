import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBuildDir, readBuildJson, writeBuildJson, type BuildJob, type BuildOwner, type BuildResult, type JobKind } from "../../runtime/modules/job/store.ts";
import { openSubscriptions, saveForReload, type JobSubscriptions } from "../../runtime/modules/job/subscriptions.ts";
import { hostState, RUNTIME_DIR } from "../../runtime/sigma/host-runtime.ts";
import { tempDir, test } from "../temp-dir.ts";

const success: BuildResult = { outcome: "succeeded", startedAt: 10, finishedAt: 20, exitCode: 0, signal: null, logSaved: true };

const partial: BuildResult = { ...success, outcome: "failed", exitCode: 2, finishedAt: 3_038_010 };

async function fixture(t: TestContext, kind: JobKind, stopGraceMs?: number) {
  const root = tempDir("sigma-reload-");
  const owner = { sessionId: randomUUID(), sessionFile: join(root, "parent.jsonl") };
  const notices: string[] = [], pushes: string[] = [], launches: string[] = [];
  const events = new EventEmitter();
  let epoch = 0, idle = true, queued = false, failNotice = false;
  let onSend: (message: any) => void | Promise<void>;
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
      ui: { notify(text: string) {
        notices.push(`${generation}: ${text}`);
        events.emit("notice");
        if (failNotice) throw new Error("fixture: UI temporarily unavailable");
      } },
    };
    registerBuildTasks({
      on(name: string, fn: (...args: any[]) => void) { hooks.set(name, fn); },
      registerTool(tool: { execute: typeof execute }) { execute = tool.execute; },
      sendMessage(message: any, options: any) {
        pushes.push(`${generation}: ${message.customType} ${options.triggerTurn} ${message.content}`);
        return onSend?.(message);
      },
    } as unknown as ExtensionAPI, {
      root: () => root,
      // Windows has no POSIX owner/mode bits or tmux paths. Only replace
      // the runner's private directory for this non-executing fixture.
      read: process.platform === "win32" ? (dir) => readBuildJson<BuildJob>(dir, "job.json")! : undefined,
      launch: async (_root: string, launchOwner: BuildOwner) => {
        const id = randomUUID(), dir = join(root, id);
        if (process.platform === "win32") mkdirSync(dir);
        else createBuildDir(root, id);
        const job: BuildJob = {
          id, version: 1, kind, owner: launchOwner, cwd: root, argv: ["true"], title: "fixture",
          createdAt: Date.now(), deadlineAt: Date.now() + 30_000, stopGraceMs, tmux: "/example/tmux",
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
  async function launch(continueAfter?: boolean): Promise<string> {
    const result = await execute("fixture", { action: "start", argv: ["true"], cwd: root, timeoutSeconds: 30, continueAfter }, undefined, undefined, ctx);
    assert.equal(result.isError, false, result.content[0].text);
    return result.details.status.id;
  }
  const finish = (id: string, result = success) => writeBuildJson(join(root, id), "result.json", result);
  async function finishWhileAttached(id: string, result = success) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const notice = once(events, "notice", { signal: controller.signal });
      finish(id, result);
      await notice;
    } finally { clearTimeout(timer); }
  }
  await load("startup");
  t.after(() => shutdown("quit"));
  await user();
  return { root, owner, launches, notices, pushes, load, shutdown, launch, finish, finishWhileAttached, user, emit, settle,
    failNotifications() { failNotice = true; },
    onSend(handler: typeof onSend) { onSend = handler; },
    setIdle(value: boolean) { idle = value; }, setQueued(value: boolean) { queued = value; } };
}

test("sigma_job: a live exit 2 reports failure and wakes the parent once even if the UI throws", async (t) => {
  const f = await fixture(t, "job");
  const errors = t.mock.method(console, "error", () => {});
  f.failNotifications();
  const id = await f.launch();
  await f.user(); await f.settle();
  await f.finishWhileAttached(id, partial);
  await f.settle(); await f.settle();
  assert.equal(f.notices.length, 1);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(f.pushes.length, 1);
  assert.match(f.pushes[0], /sigma-build-result true/);
  assert.match(f.pushes[0], /latest user instructions.*take precedence/is);
  for (const text of [f.notices[0], f.pushes[0]]) {
    assert.ok(text.includes(id));
    assert.match(text, /· failed · fixture\nExit: 2\nDuration: 3038\.0s/);
  }
  assert.deepEqual(f.launches, [id]);
});

test("sigma_job: a missed rename and a busy parent recover without a new prompt or settled event", async (t) => {
  const f = await fixture(t, "job");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  f.setIdle(false);
  const id = await f.launch();
  f.finish(id, partial);
  // Advance the backstop synchronously, before fs.watch can deliver its event.
  t.mock.timers.tick(5_000);
  assert.equal(f.notices.length, 1);
  assert.equal(f.pushes.length, 0);
  f.setIdle(true); f.setQueued(true);
  t.mock.timers.tick(5_000);
  assert.equal(f.pushes.length, 0);
  f.setQueued(false);
  t.mock.timers.tick(5_000);
  assert.equal(f.pushes.length, 1);
  assert.ok(f.pushes[0].includes(id));
  await nextTurn(); await f.settle();
  assert.equal(f.notices.length, 1);
  assert.equal(f.pushes.length, 1);
});

test("sigma_job: recorded exits 0 and 2 still wake when the log is incomplete; opt-out and cancellation do not", async (t) => {
  const f = await fixture(t, "job");
  for (const result of [success, partial]) {
    const id = await f.launch();
    await f.finishWhileAttached(id, { ...result, logSaved: false });
    const text = f.pushes.at(-1)!;
    assert.ok(text.includes(id) && text.includes(`Exit: ${result.exitCode}`));
    assert.match(text, /Log \(not confirmed saved\)/);
  }
  await f.finishWhileAttached(await f.launch(false), partial);
  await f.finishWhileAttached(await f.launch(), { ...partial, outcome: "cancelled" });
  assert.equal(f.notices.length, 4);
  assert.equal(f.pushes.length, 2);
});

test("sigma_job: retry an explicit rejection once across user messages; a matching custom start confirms it", async (t) => {
  const f = await fixture(t, "job");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  f.onSend((message) => {
    if (f.pushes.length === 1) return Promise.reject(new Error("fixture rejection"));
    return f.emit("message_start", { message: { role: "custom", ...message } });
  });
  const id = await f.launch();
  f.finish(id, partial);
  t.mock.timers.tick(5_000);
  await nextTurn();
  assert.equal(f.pushes.length, 1);
  await f.user();
  t.mock.timers.tick(5_000);
  assert.equal(f.pushes.length, 2);
  assert.ok(f.pushes.every(text => text.includes(id)));
  t.mock.timers.tick(65_000);
  await f.settle();
  assert.equal(f.notices.length, 1);
  assert.equal(f.pushes.length, 2);
  assert.deepEqual(f.launches, [id]);
});

test("sigma_job: reload preserves the retry limit; abort revokes a queued retry", async (t) => {
  const f = await fixture(t, "job");
  f.onSend(() => { throw new Error("fixture refusal"); });
  const first = await f.launch();
  await f.finishWhileAttached(first, partial);
  await f.shutdown(); await f.load(); await f.settle();
  assert.equal(f.pushes.length, 2);
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /automatic follow-up failed.*\/tasks/);
  assert.ok(f.notices[1].includes(first));
  await f.finishWhileAttached(await f.launch(), partial);
  await f.emit("agent_settled", { aborted: true });
  await f.user(); await f.settle();
  assert.equal(f.pushes.length, 3);
});

test("sigma_job: a void send without a matching message_start warns instead of blindly replaying", async (t) => {
  const f = await fixture(t, "job");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const id = await f.launch();
  f.finish(id, partial);
  t.mock.timers.tick(5_000);
  await f.user();
  await f.emit("message_start", { message: { role: "custom", customType: "sigma-build-result", details: { deliveryId: "other" } } });
  t.mock.timers.tick(60_000);
  await f.settle();
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /automatic follow-up was not confirmed.*\/tasks/);
  assert.ok(f.notices[1].includes(id));
  assert.equal(f.pushes.length, 1);
});

test("a reload during TERM grace still observes a timeout written after the old 8s cutoff", async (t) => {
  const f = await fixture(t, "job", 30_000);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const id = await f.launch();
  t.mock.timers.tick(30_000 + 8_000);
  assert.deepEqual(f.notices, []);
  await f.shutdown(); await f.load();
  t.mock.timers.tick(4_000);
  assert.deepEqual(f.notices, []);
  f.finish(id, { ...success, outcome: "timed_out", signal: "SIGTERM", exitCode: null });
  t.mock.timers.tick(60_000); // Final read also works if the filesystem event hasn't arrived.
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /timed_out/);
  assert.deepEqual(f.pushes, []);
});

test("observation is bounded for a missing result and respects the manifest's custom grace", async (t) => {
  const f = await fixture(t, "job", 90_000);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await f.launch();
  t.mock.timers.tick(30_000 + 90_000 + 1_500);
  assert.deepEqual(f.notices, []);
  t.mock.timers.tick(10_000);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /unknown/);
  assert.deepEqual(f.pushes, []);
});

test("an old build without a grace field keeps the original 8s observation window", async (t) => {
  const f = await fixture(t, "build");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await f.launch();
  t.mock.timers.tick(30_000 + 7_999);
  assert.deepEqual(f.notices, []);
  t.mock.timers.tick(1);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /unknown/);
});

function legacySubscriptions() {
  return hostState(`job-subscriptions:${RUNTIME_DIR}`, () => new Map<JobKind, JobSubscriptions>());
}

test("consume legacy data per kind, prefer the new slot, and discard stale owners on first open", () => {
  const legacy = legacySubscriptions();
  const owner = { sessionId: "original", sessionFile: "parent.jsonl" };
  const state: JobSubscriptions = { owner, generation: 2, eligible: true, watching: new Map(), pending: new Map() };
  legacy.set("build", state);
  legacy.set("job", state);
  const newer = { ...state, generation: 3, watching: new Map([["id", { generation: 3, continueAfter: true }]]) };
  saveForReload("job", newer);
  assert.equal(openSubscriptions("job", owner, true), newer);
  assert.equal(openSubscriptions("job", owner, true)?.generation, 0);
  assert.equal(openSubscriptions("build", owner, true), state);
  for (const [current, reload] of [
    [{ ...owner, sessionId: "different" }, true], [{ ...owner, sessionFile: "different" }, true],
    [undefined, true], [owner, false],
  ] as const) {
    legacy.set("job", state);
    assert.notEqual(openSubscriptions("job", current, reload), state);
    assert.equal(openSubscriptions("job", owner, true)?.generation, 0);
  }
  assert.equal(legacy.size, 0);
});

for (const kind of ["job", "build"] as const) {
  test(`${kind}: batch eligible results across user messages even when UI notifications fail`, async (t) => {
    const f = await fixture(t, kind);
    f.failNotifications();
    f.setIdle(false);
    const old = await f.launch();
    await f.user();
    const silent = await f.launch(false), current = await f.launch();
    for (const id of [old, silent, current]) await f.finishWhileAttached(id);
    assert.equal(f.pushes.length, 0);
    f.setIdle(true);
    await f.settle(); await f.settle();
    assert.equal(f.notices.length, 3);
    assert.equal(f.pushes.length, 1);
    assert.ok(f.pushes[0].includes(old) && f.pushes[0].includes(current));
    assert.ok(!f.pushes[0].includes(silent));
  });

  test(`${kind}: first upgrade restores legacy observers and pending continuations exactly once`, async (t) => {
    const f = await fixture(t, kind);
    const running = await f.launch();
    await f.shutdown();
    const state = openSubscriptions(kind, f.owner, true)!;
    const pending = randomUUID();
    state.pending.set(pending, { id: pending, title: "earlier", cwd: f.root, deadlineAt: 100,
      state: "succeeded", result: success, logPath: "saved.log" });
    legacySubscriptions().set(kind, state); // Shape and key written by the pre-handoff extension.
    f.finish(running);
    await f.load();
    await f.shutdown(); await f.load(); await f.settle();
    assert.equal(f.notices.length, 1);
    assert.ok(f.notices[0].includes(running));
    assert.equal(f.pushes.length, 1);
    assert.ok(f.pushes[0].includes(pending) && f.pushes[0].includes(running));
    assert.deepEqual(f.launches, [running]);
    assert.equal(legacySubscriptions().has(kind), false);
  });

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
    await f.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } });
    await f.user();
    const silent = await f.launch(false), current = await f.launch();
    await f.user();
    await f.shutdown();
    f.finish(old); f.finish(silent); f.finish(current, partial);
    await f.load();
    assert.equal(f.notices.length, 3);
    assert.equal(f.pushes.length, 1);
    assert.ok(f.pushes[0].includes(current));
    assert.match(f.pushes[0], /· failed · fixture\nExit: 2/);
    assert.ok(!f.pushes[0].includes(old) && !f.pushes[0].includes(silent));
  });

  test(`${kind}: a pending wakeup survives reload without repeating its notice or interrupting input`, async (t) => {
    const f = await fixture(t, kind);
    f.setIdle(false);
    const id = await f.launch();
    await f.finishWhileAttached(id);
    await f.shutdown(); f.setIdle(true); f.setQueued(true); await f.load();
    assert.equal(f.pushes.length, 0);
    f.setQueued(false); await f.user(); await f.settle(); await f.settle();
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
    await f.emit("session_tree"); await f.user(); await f.finishWhileAttached(changed);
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
