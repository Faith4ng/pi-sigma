import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { tempDir, test } from "../temp-dir.ts";
import { acknowledgeChild } from "./child-ready-fixture.ts";
import { FileLease, ownerAlive, processStartTime } from "../../runtime/sigma/file-lease.ts";
import { maxActiveChildren } from "../../runtime/sigma/config.ts";
import { StateStore, sigmaStateDir } from "../../runtime/modules/subagent/storage.ts";
import { hostState } from "../../runtime/sigma/host-runtime.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { removeTaskScratchRoot, SIGMA_SCRATCH_TTL_MS } from "../../runtime/sigma/path-policy.ts";
import { runPaneChild, createViewSnapshot, releaseTranscriptOwner, __test__, __testOnly } from "../../runtime/modules/subagent/pane-runner.ts";
import { assertNoForeignSessionWriters, deleteSessionGroup, moveGroupToTrash } from "../../runtime/modules/subagent/picker.ts";
import type { ChildRunOptions, ChildRunResult, TaskRecord } from "../../runtime/modules/subagent/types.ts";

const exec = promisify(execFile);
const moduleUrl = (name: string) => new URL(`../../runtime/${name}.ts`, import.meta.url).href;
function task(root: string, id = randomUUID()): TaskRecord {
  return { taskId: id, parentSessionPath: join(root, "parent.jsonl"), parentCwd: root,
    role: "explorer", taskTitle: "fixture", prompt: "fixture", status: "completed",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    attemptNumber: 0, attempts: [], timeoutSeconds: 60, authorizedPaths: [] };
}
function isolatedStore(root: string): StateStore {
  return Object.assign(Object.create(StateStore.prototype), {
    dir: join(root, "state"), path: join(root, "state", "tasks.json"), legacyDir: join(root, "legacy"),
  });
}

test("independent processes preserve every task while writing the same cwd ledger", async () => {
  const root = tempDir("sigma-ledger-processes-");
  const store = isolatedStore(root);
  const code = `import {StateStore} from ${JSON.stringify(moduleUrl("modules/subagent/storage"))};
    const [root,prefix] = process.argv.slice(1);
    const store=Object.assign(Object.create(StateStore.prototype),{dir:root+'/state',path:root+'/state/tasks.json',legacyDir:root+'/legacy'});
    for(let n=0;n<60;n++) store.upsert({...${JSON.stringify(task(root))},taskId:prefix+'-'+n});`;
  await Promise.all(["a", "b", "c"].map((prefix) => exec(process.execPath, ["--input-type=module", "-e", code, root, prefix])));
  assert.equal(store.list().length, 180);
  for (const prefix of ["a", "b", "c"]) assert.ok(store.load().tasks[`${prefix}-59`]);
});

test("a stale aggregate save merges explicit tasks instead of deleting foreign updates", () => {
  const store = isolatedStore(tempDir("sigma-ledger-merge-"));
  const first = task(store.dir), second = task(store.dir);
  store.upsert(first);
  const snapshot = store.load();
  store.upsert(second);
  first.taskTitle = "updated";
  snapshot.tasks[first.taskId] = first;
  store.save(snapshot);
  assert.equal(store.list().length, 2);
  assert.equal(store.load().tasks[first.taskId].taskTitle, "updated");
});

test("malformed and unsupported legacy ledgers remain byte-identical after refused writes", () => {
  const store = isolatedStore(tempDir("sigma-ledger-corrupt-"));
  mkdirSync(store.dir);
  for (const raw of ["{truncated", '{"version":99,"tasks":{}}', '{"version":1,"tasks":{"bad":{}}}']) {
    writeFileSync(store.path, raw);
    assert.throws(() => store.load(), /original data preserved/);
    assert.throws(() => store.upsert(task(store.dir)), /writes refused/);
    assert.throws(() => store.remove("bad"), /writes refused/);
    assert.equal(readFileSync(store.path, "utf8"), raw);
  }
});

test("unchanged legacy history is validated once, and a changed corrupt base invalidates that cache", (t) => {
  const root = tempDir("sigma-ledger-cache-"), store = isolatedStore(root), legacy = task(root);
  mkdirSync(store.dir);
  writeFileSync(store.path, JSON.stringify({ version: 1, tasks: { [legacy.taskId]: legacy } }));
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", ((path: any, ...args: any[]) => {
    if (path === store.path) reads++;
    return (read as any)(path, ...args);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (let i = 0; i < 100; i++) store.upsert(task(root));
  assert.equal(reads, 1, "writing one task never rescans all historical tasks");
  const snapshot = store.load(); snapshot.tasks[legacy.taskId].taskTitle = "mutated by caller";
  assert.equal(store.load().tasks[legacy.taskId].taskTitle, "fixture", "cached state is not shared mutable state");
  writeFileSync(store.path, "corrupted after first successful validation");
  assert.throws(() => store.upsert(task(root)), /original data preserved/);
  assert.equal(reads, 2);
});

test("an unreadable legacy migration is not silently replaced by an empty new store", (t) => {
  const root = tempDir("sigma-migration-corrupt-"), path = join(root, ".pi", "sigma", "tasks.json");
  mkdirSync(join(root, ".pi", "sigma"), { recursive: true });
  writeFileSync(path, "invalid legacy data");
  t.after(() => rmSync(sigmaStateDir(root), { recursive: true, force: true }));
  assert.throws(() => new StateStore(root), /legacy migration did not complete/);
  assert.equal(readFileSync(path, "utf8"), "invalid legacy data");
});

test("corrupt task shards cannot be overwritten and tombstones hide legacy copies", () => {
  const root = tempDir("sigma-ledger-shards-");
  const store = isolatedStore(root), legacy = task(root);
  mkdirSync(store.dir);
  const raw = JSON.stringify({ version: 1, tasks: { [legacy.taskId]: legacy } });
  writeFileSync(store.path, raw);
  store.remove(legacy.taskId);
  assert.equal(store.list().length, 0);
  assert.equal(readFileSync(store.path, "utf8"), raw);
  store.upsert(legacy);
  writeFileSync(store.taskPath(legacy.taskId), "broken record");
  assert.throws(() => store.upsert(legacy), /original data preserved/);
  assert.throws(() => store.remove(legacy.taskId), /original data preserved/);
  assert.throws(() => store.load(), /original data preserved/);
  assert.equal(readFileSync(store.taskPath(legacy.taskId), "utf8"), "broken record");
});

test("single-writer leases reject a second process and reclaim a confirmed dead owner", async () => {
  const root = tempDir("sigma-lease-processes-"), identity = join(root, "transcript.jsonl");
  const first = FileLease.acquire("transcript writer", identity, root);
  const code = `import {FileLease} from ${JSON.stringify(moduleUrl("sigma/file-lease"))};
    const [root,identity]=process.argv.slice(1); FileLease.acquire('transcript writer',identity,root);`;
  await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", code, root, identity]), /already owned/);
  first.release(); first.release();
  await exec(process.execPath, ["--input-type=module", "-e", code, root, identity]);
  const reclaimed = FileLease.acquire("transcript writer", identity, root);
  reclaimed.release();
  assert.equal(existsSync(first.path), false);
  assert.equal(ownerAlive({ pid: process.pid, startTime: processStartTime(process.pid) }), true);
  // No kernel start marker means we cannot prove that a live PID was reused.
  assert.equal(ownerAlive({ pid: process.pid, startTime: "wrong-kernel-start" }), !processStartTime(process.pid));
});

test("a corrupt lease is unknown ownership, never permission to overwrite", () => {
  const root = tempDir("sigma-lease-corrupt-"), identity = join(root, "session.jsonl");
  const lease = FileLease.acquire("transcript writer", identity, root);
  const valid = JSON.parse(readFileSync(lease.path, "utf8"));
  for (const entry of [
    "corrupt owner",
    JSON.stringify({ ...valid, pid: 2 ** 54 }),
    JSON.stringify({ ...valid, startTime: 123 }),
    JSON.stringify({ ...valid, startTime: "unreadable" }),
    JSON.stringify({ ...valid, token: "" }),
  ]) {
    writeFileSync(lease.path, entry);
    assert.throws(() => FileLease.acquire("transcript writer", identity, root), /unknown/);
    assert.equal(readFileSync(lease.path, "utf8"), entry);
  }
  lease.release();
  assert.equal(existsSync(lease.path), true);
});

test("history viewing copies the transcript to a new identity and cannot append to its source", async () => {
  const root = tempDir("sigma-view-copy-"), path = join(root, "source.jsonl");
  const body = JSON.stringify({ type: "message", message: { role: "user", content: "original" } }) + "\n";
  const raw = JSON.stringify({ type: "session", version: 3, id: randomUUID(), cwd: root }) + "\n" + body;
  writeFileSync(path, raw);
  const snapshot = await createViewSnapshot(path);
  try {
    assert.notEqual(snapshot, path);
    const header = JSON.parse(readFileSync(snapshot, "utf8").split("\n")[0]);
    assert.notEqual(header.id, JSON.parse(raw.split("\n")[0]).id);
    assert.ok(readFileSync(snapshot, "utf8").endsWith(body));
    appendFileSync(snapshot, '{"type":"model_change"}\n');
    assert.equal(readFileSync(path, "utf8"), raw);
  } finally {
    rmSync(snapshot);
    rmdirSync(dirname(snapshot));
  }
});

test("transcript handover refuses active, human, failed-close and unconfirmed writers", async () => {
  const path = join(tempDir("sigma-writer-handover-"), "child.jsonl");
  let live = true, closes = 0, status = "working", label = "✓ explorer", fail = false, confirm = true;
  const herdr: any = { available: true, owned: { claimTab() {}, releaseTab() {} },
    listTabsAsync: () => [{ tab_id: "test-tab", label }],
    listAgentsAsync: () => live ? [{ tab_id: "test-tab", agent_status: status, agent_session: { value: path } }] : [],
    closeTabAsync: () => { closes++; if (fail) throw new Error("close failed"); if (confirm) live = false; } };
  await assert.rejects(() => releaseTranscriptOwner(herdr, path), /still active/);
  assert.equal(closes, 0);
  status = "idle"; label = "human";
  await assert.rejects(() => releaseTranscriptOwner(herdr, path), /human-owned/);
  label = "↺ explorer"; fail = true;
  await assert.rejects(() => releaseTranscriptOwner(herdr, path), /resume refused/);
  fail = false; confirm = false;
  await assert.rejects(() => releaseTranscriptOwner(herdr, path), /still has a live writer/);
  confirm = true;
  assert.deepEqual((await releaseTranscriptOwner(herdr, path)).closed, [label]);
});

test("TTL and host quit preserve a retained child manually returned to working", async () => {
  const root = tempDir("sigma-retention-active-");
  const originalTmp = process.env.PI_SIGMA_TMP_ROOT;
  process.env.PI_SIGMA_TMP_ROOT = root;
  let status = "working", closes = 0, releases = 0;
  const herdr: any = { available: true, getAsync: () => ({ agent_status: status }),
    quit: () => { throw new Error("must never type /quit"); }, closeTabAsync: () => { closes++; } };
  try {
    __test__.retainFinishedChildTab(herdr, "test-agent", "test-retained", 5, undefined,
      { sessionPath: join(root, "child.jsonl"), releaseWriter: () => releases++ });
    await delay(20);
    assert.equal(closes, 0);
    await __test__.closeLater(herdr, "test-agent", "test-retained", 0, undefined, true);
    const { closeRetainedChildTabsOnExit } = await import("../../runtime/modules/subagent/pane-runner.ts");
    await closeRetainedChildTabsOnExit();
    assert.equal(closes, 0); assert.equal(releases, 0);
    status = "idle";
    await closeRetainedChildTabsOnExit();
    assert.equal(closes, 1); assert.equal(releases, 1);
  } finally {
    if (originalTmp === undefined) delete process.env.PI_SIGMA_TMP_ROOT; else process.env.PI_SIGMA_TMP_ROOT = originalTmp;
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function result(options: ChildRunOptions): ChildRunResult {
  return { sessionId: options.sessionId, report: "settled report", stderr: "", exitCode: 0,
    cancelled: false, infraFailure: false, retryable: false, promptAccepted: true,
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() };
}
function managerFixture(t: Parameters<Parameters<typeof test>[1]>[0], runner: (options: ChildRunOptions) => Promise<ChildRunResult>) {
  const root = tempDir("sigma-manager-lifecycle-"), store = isolatedStore(root);
  mkdirSync(join(root, "sessions"));
  const manager = new TaskManager({ store, parentCwd: root, parentSessionPath: join(root, "parent.jsonl"),
    sessionDir: join(root, "sessions"), runChild: runner });
  t.after(() => { manager.disposeWatch(); manager.releaseOwnership();
    for (const task of manager.list()) if (task.scratchRoot) removeTaskScratchRoot(task.scratchRoot); });
  return { manager, root, store };
}

test("cancelled tasks keep the final report unread until their runner has settled", async (t) => {
  const entered = deferred<void>(), finish = deferred<void>();
  const { manager, root, store } = managerFixture(t, async (options) => {
    entered.resolve();
    await finish.promise;
    return { ...result(options), cancelled: true, exitCode: 130 };
  });
  const { task } = manager.spawn({ role: "explorer", task: "hold for report", workspaceRoot: root });
  const id = task.taskId;
  await entered.promise;
  await manager.cancel(id);
  const waiter = manager.awaitTerminal(id, new AbortController().signal);
  try {
    for (const ids of [undefined, [id, id]]) {
      const snapshot = manager.harvest(ids);
      assert.deepEqual(snapshot.items, []);
      assert.deepEqual(snapshot.unfinished, [id]);
    }
    const view = manager.status(id, true);
    assert.equal(view.status, "cancelled");
    assert.equal(view.report, undefined);
    assert.equal(view.reportPath, undefined);
    assert.equal(view.reusable, false);
    assert.match(view.currentPhase ?? "", /final report/);
    assert.equal(manager.reconcile(id), false);
    assert.equal(store.list()[0].reconciled, false);
  } finally {
    finish.resolve();
    await waiter;
  }
  assert.equal((await waiter)?.report, "settled report");
  assert.equal(manager.status(id).reconciled, false);
  assert.deepEqual(manager.harvest().items.map(item => item.report), ["settled report"]);
  assert.deepEqual(manager.harvest().items, []);
  assert.equal(manager.status(id, true).report, "settled report");
  assert.equal(store.list()[0].reconciled, true);
});

test("a queued cancellation has no live writer and is immediately collectable", async (t) => {
  const finish = deferred<void>();
  const { manager, root } = managerFixture(t, async () => assert.fail("a queued child must not start"));
  const busy = Array.from({ length: maxActiveChildren() }, () =>
    manager.runReview(randomUUID(), new AbortController().signal, () => finish.promise));
  try {
    const { task } = manager.spawn({ role: "explorer", task: "queued", workspaceRoot: root });
    assert.equal(task.status, "queued");
    await manager.cancel(task.taskId);
    assert.equal(manager.harvest().items[0].status, "cancelled");
    assert.equal(manager.status(task.taskId).reconciled, true);
    assert.deepEqual(manager.harvest().unfinished, []);
  } finally {
    finish.resolve();
    await Promise.all(busy);
  }
});

test("cold restart preserves the original scratch deadline", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const { manager, root, store } = managerFixture(t, async (options) => result(options));
  const { task } = manager.spawn({ role: "explorer", task: "scratch expiry", workspaceRoot: root });
  await manager.awaitTerminal(task.taskId, new AbortController().signal);
  const expiry = start + SIGMA_SCRATCH_TTL_MS;
  assert.equal(Date.parse(task.scratchExpiresAt!), expiry);
  manager.releaseOwnership();
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start + 10_000 });
  const replacement = new TaskManager({ store, parentCwd: root, parentSessionPath: task.parentSessionPath,
    sessionDir: join(root, "sessions") });
  t.after(() => replacement.releaseOwnership());
  assert.equal(replacement.get(task.taskId)?.scratchExpiresAt, task.scratchExpiresAt);
  t.mock.timers.tick(expiry - Date.now() - 1);
  assert.equal(existsSync(task.scratchRoot!), true);
  t.mock.timers.tick(2);
  assert.equal(existsSync(task.scratchRoot!), false);
});

test("released managers cannot delete scratch retained by a new owner", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { manager, root, store } = managerFixture(t, async (options) => result(options));
  const { task } = manager.spawn({ role: "explorer", task: "scratch ownership", workspaceRoot: root });
  await manager.awaitTerminal(task.taskId, new AbortController().signal);
  manager.releaseOwnership();
  store.upsert({ ...task, status: "orphaned" });
  const replacement = new TaskManager({ store, parentCwd: root, parentSessionPath: task.parentSessionPath,
    sessionDir: join(root, "sessions") });
  t.after(() => replacement.releaseOwnership());
  t.mock.timers.tick(SIGMA_SCRATCH_TTL_MS + 1);
  assert.equal(existsSync(task.scratchRoot!), true);
});

test("cancel stops the controller even when report and ledger persistence both fail", async (t) => {
  const entered = deferred<ChildRunOptions>(), stopped = deferred<void>();
  const h = managerFixture(t, async (options) => {
    entered.resolve(options);
    await stopped.promise;
    return { ...result(options), cancelled: options.signal.aborted, exitCode: 130 };
  });
  const { task } = h.manager.spawn({ role: "explorer", task: "hold for cancel", workspaceRoot: h.root });
  const options = await entered.promise;
  rmSync(h.store.dir, { recursive: true, force: true });
  writeFileSync(h.store.dir, "not a directory");
  try {
    await h.manager.cancel(task.taskId);
    assert.equal(options.signal.aborted, true);
    assert.equal(task.status, "cancelled");
  } finally {
    stopped.resolve();
    await nextTurn();
    rmSync(h.store.dir);
  }
});

test("session deletion cancellation drains actual teardown and resume cannot overlap it", async (t) => {
  const entered = deferred<ChildRunOptions>(), finish = deferred<void>();
  const h = managerFixture(t, async (options) => { entered.resolve(options); await finish.promise; return result(options); });
  const { task } = h.manager.spawn({ role: "explorer", task: "drain", workspaceRoot: h.root });
  await entered.promise;
  let drained = false;
  const drain = h.manager.cancelForSessions([task.parentSessionPath], "delete").then(() => { drained = true; });
  await nextTurn();
  assert.equal(drained, false);
  assert.throws(() => h.manager.startRevive({ taskId: task.taskId, message: "resume" }, new AbortController().signal), /shutting down/);
  finish.resolve(); await drain;
  assert.equal(drained, true);
});

test("deleting a failed attempt preserves an active retry and its surviving report", async (t) => {
  const entered = deferred<ChildRunOptions>(), finish = deferred<void>();
  const { manager, root, store } = managerFixture(t, async (options) => {
    entered.resolve(options);
    await finish.promise;
    return { ...result(options), sessionPath: join(options.cwd, "retry.jsonl") };
  });
  const { task } = manager.spawn({ role: "explorer", task: "retry", workspaceRoot: root });
  const options = await entered.promise;
  const previous = join(root, "failed.jsonl");
  const retry = join(options.cwd, "retry.jsonl");
  writeFileSync(retry, "fixture");
  task.attempts.unshift({ attemptId: "old", sessionId: "old", sessionPath: previous, status: "failed" });
  task.attemptNumber++;
  task.childSessionPath = previous; // stale until onStarted publishes the new path
  try {
    const cancellation = manager.cancelForSessions([previous], "delete");
    assert.equal(options.signal.aborted, false);
    await cancellation;
    options.onStarted?.(undefined, retry);
    await manager.cancelForSessions([previous], "delete");
    assert.equal(options.signal.aborted, false);
  } finally { finish.resolve(); }
  await nextTurn();
  assert.equal(task.status, "completed");
  assert.ok(task.reportPath && existsSync(task.reportPath));
  await manager.removeFinishedForSessions([previous]);
  assert.equal(manager.get(task.taskId), task);
  assert.equal(store.list()[0]?.status, "completed");
  assert.ok(existsSync(task.reportPath));
  await manager.removeFinishedForSessions([previous, retry]);
  assert.equal(manager.get(task.taskId), undefined);
  assert.equal(store.list().length, 0);
});

test("one parent supervisor lease rejects duplicate managers and can be explicitly handed over", (t) => {
  const h = managerFixture(t, async (options) => result(options));
  const options = { store: h.store, parentCwd: h.root, parentSessionPath: join(h.root, "parent.jsonl"), sessionDir: h.root };
  assert.throws(() => new TaskManager(options), /already owned/);
  h.manager.releaseOwnership();
  const replacement = new TaskManager(options);
  replacement.releaseOwnership(); replacement.disposeWatch();
});

test("resume acceptance rejects invalid requests synchronously without publishing an old report", (t) => {
  const h = managerFixture(t, async (options) => result(options));
  assert.throws(() => h.manager.startRevive({ taskId: "unknown", message: "resume" }, new AbortController().signal), /not found/);
  assert.equal(h.manager.list().length, 0);
});

test("deletion guard refuses foreign writers but permits only explicitly owned paths before cancel", () => {
  const path = join(tempDir("sigma-delete-guard-"), "child.jsonl");
  const agents = [{ agent_session: { value: path } }];
  assert.throws(() => assertNoForeignSessionWriters([path], agents, new Set()), /still open/);
  assert.doesNotThrow(() => assertNoForeignSessionWriters([path], agents, new Set([path])));
});

test("missing trash refuses deletion before contacting Herdr or cancelling tasks", async (t) => {
  const path = join(tempDir("sigma-no-trash-"), "session.jsonl");
  writeFileSync(path, "original session");
  const previous = process.env.PATH;
  process.env.PATH = "";
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  const messages: string[] = [];
  const ctx = {
    sessionManager: { getSessionFile: () => undefined },
    ui: { notify: (message: string) => messages.push(message) },
  };
  let cancelled = false;
  const manager = { cancelForSessions() { cancelled = true; } };
  assert.deepEqual(await deleteSessionGroup(ctx as never, manager as never, [{ path }] as never), []);
  assert.equal(cancelled, false);
  assert.match(messages.join(" "), /gio trash or trash on PATH/);
  assert.equal(readFileSync(path, "utf8"), "original session");
});

test("unavailable trash preserves every source file and never falls back to permanent unlink", async () => {
  const root = tempDir("sigma-delete-no-trash-"), path = join(root, "session.jsonl");
  writeFileSync(path, "original session");
  const commands: string[] = [];
  const verdict = await moveGroupToTrash([path], async (command) => {
    commands.push(command); throw new Error("trash unavailable");
  });
  assert.deepEqual(commands, ["gio", "trash"]);
  assert.deepEqual(verdict.deleted, []);
  assert.equal(verdict.failures.length, 1);
  assert.equal(readFileSync(path, "utf8"), "original session");
});

for (const stage of ["tab creation", "startup", "delivery", "wall budget"] as const) {
  test(`runner stops promptly during ${stage} and retires the created surface`, async (t) => {
    const root = tempDir("sigma-runner-cancel-"), entered = deferred<void>(), hold = deferred<boolean>();
    const controller = new AbortController();
    const previousTmp = process.env.PI_SIGMA_TMP_ROOT;
    process.env.PI_SIGMA_TMP_ROOT = root;
    let launched = 0, closed = 0, prompts = 0;
    let launchEnv!: Record<string, string>;
    const herdr: any = { available: true, context: { socketPath: join(root, "fake.sock") },
      snapshotAsync: () => ({ panes: [] }), listTabsAsync: () => [], listAgentsAsync: () => [],
      owned: { claimTab() {}, releaseTab() {} },
      createChildTabAsync: async ({ env }: { env: Record<string, string> }) => {
        launchEnv = env;
        if (stage === "tab creation") { entered.resolve(); await hold.promise; }
        return { tab: { tab_id: "wTest:tCancel" }, pane: { pane_id: "wTest:pCancel" } };
      },
      closeTabAsync: () => { closed++; }, renamePaneAsync() {}, processInfoAsync: () => ({}),
      runInPaneUntil: async () => { if (stage !== "delivery") { entered.resolve(); return hold.promise; } return true; },
      runInPaneAsync: async () => { launched++; acknowledgeChild(root, launchEnv); },
      getAsync: async () => ({ name: "fake", agent_status: "idle" }),
      promptAsync: async () => { prompts++; entered.resolve(); await hold.promise; },
    };
    __testOnly.herdrFactory = () => herdr;
    __testOnly.socketFactory = () => ({ connect: async () => {}, subscribe: async () => {}, on() {}, watch() {}, prime() {}, close() {} }) as never;
    t.after(() => {
      __testOnly.herdrFactory = null; __testOnly.socketFactory = null;
      if (previousTmp === undefined) delete process.env.PI_SIGMA_TMP_ROOT; else process.env.PI_SIGMA_TMP_ROOT = previousTmp;
    });
    const running = runPaneChild({ role: "explorer", prompt: "fixture", name: "fixture", cwd: root, scratchRoot: join(root, "scratch"),
      parentSessionPath: join(root, "parent.jsonl"), sessionDir: root, sessionId: randomUUID(), attemptId: randomUUID(),
      taskId: randomUUID(), signal: controller.signal, timeoutSeconds: stage === "wall budget" ? 0.05 : 5 });
    await entered.promise;
    const started = Date.now();
    if (stage !== "wall budget") controller.abort();
    if (stage === "tab creation") {
      assert.equal(closed, 0, "wait for the created surface identity before retiring it");
      hold.resolve(true);
    }
    const settled = await running;
    assert.ok(Date.now() - started < 1_000, "does not wait for startup/delivery RPC timeout");
    assert.equal(settled.cancelled, stage !== "wall budget");
    assert.equal(settled.failureKind, stage === "wall budget" ? "wall_timeout" : undefined);
    assert.equal(closed, 1);
    assert.equal(prompts, stage === "delivery" ? 1 : 0);
    assert.equal(launched, stage === "delivery" ? 1 : 0);
    hold.resolve(true); await nextTurn();
    assert.equal(closed, 1, "late startup resolution cannot relaunch or mutate the result");
  });
}

test("an already-aborted runner never constructs a backend or launches a surface", async () => {
  const controller = new AbortController(); controller.abort();
  __testOnly.herdrFactory = () => { throw new Error("must not construct"); };
  try {
    const settled = await runPaneChild({ signal: controller.signal, timeoutSeconds: 1, sessionId: "not-launched" } as ChildRunOptions);
    assert.equal(settled.cancelled, true);
  } finally { __testOnly.herdrFactory = null; }
});

test("host state is shared across extension module generations", async () => {
  const key = randomUUID();
  const first = hostState(key, () => ({ controller: new AbortController(), queue: [1] }));
  const reloaded = await import(`../../runtime/sigma/host-runtime.ts?generation=${randomUUID()}`);
  const second = reloaded.hostState(key, () => { throw new Error("must reuse"); });
  assert.equal(first, second);
});
