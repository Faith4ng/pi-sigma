import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { closeFinishedJobViewsForSessionShutdown, finalizeBuildView, rememberJobView } from "../../runtime/modules/job/retention.ts";
import { createBuildDir, readBuildJson, readBuildStatus, writeBuildJson, type BuildJob, type BuildResult, type BuildView, type BuildViewResult } from "../../runtime/modules/job/store.ts";
import { finishBuildView } from "../../runtime/modules/job/terminal.ts";
import { tempDir, test } from "../temp-dir.ts";

const result: BuildResult = { outcome: "succeeded", finishedAt: 20, exitCode: 0, signal: null, logSaved: true };
const view: BuildView = { tabId: "w1:t2", paneId: "w1:p2", workspaceId: "w1", label: "job: fixture" };

function fixture(root: string, overrides: Partial<BuildJob> = {}) {
  const id = randomUUID();
  const dir = createBuildDir(root, id);
  const job: BuildJob = {
    version: 1, id, kind: "job", finishedPaneTtlMs: 30_000,
    owner: { sessionId: "fixture", sessionFile: join(root, "fixture.jsonl") },
    cwd: root, argv: ["true"], title: "fixture", createdAt: 1, deadlineAt: 100,
    tmux: "/example/tmux", herdr: { binary: "/example/herdr", socket: "/example/herdr.sock", identity: "fixture" },
    ...overrides,
  };
  writeBuildJson(dir, "job.json", job);
  writeBuildJson(dir, "view.json", view);
  return { dir, job };
}

const viewReceipt = (dir: string) => readBuildJson<BuildViewResult>(dir, "view-result.json");
const quitRequest = (dir: string) => readBuildJson(dir, "retire-view.json");

test("the runner saves a retained view until the job TTL elapses, independent of Pi", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dir, job } = fixture(tempDir("psb-"));
  writeBuildJson(dir, "result.json", result);
  const attempts: Array<boolean | undefined> = [];
  const done = finalizeBuildView(dir, job, result, async (_dir, _job, _result, options) => {
    assert.deepEqual(options?.expectedView, view);
    assert.deepEqual(readBuildJson(dir, "result.json"), result, "the durable result precedes tab cleanup");
    attempts.push(options?.deferClose);
    return options?.deferClose ? "kept" : "closed";
  });
  await Promise.resolve();
  assert.equal(viewReceipt(dir)?.state, "retained");
  t.mock.timers.tick(29_999);
  assert.deepEqual(attempts, [true]);
  t.mock.timers.tick(1);
  await done;
  assert.deepEqual(attempts, [true, undefined]);
  assert.equal(viewReceipt(dir)?.state, "closed");
  assert.deepEqual(readBuildStatus(dir, job).result, result);
});

test("zero TTL attempts immediate cleanup; build, pinned, and legacy views are not scheduled", async () => {
  const root = tempDir("psb-");
  for (const overrides of [
    { finishedPaneTtlMs: 0 }, { kind: "build" as const }, { keepTab: true }, { finishedPaneTtlMs: undefined },
  ]) {
    const { dir, job } = fixture(root, overrides);
    writeBuildJson(dir, "result.json", result);
    const optionsSeen: Array<Parameters<typeof finishBuildView>[3]> = [];
    await finalizeBuildView(dir, job, result, async (_dir, _job, _result, options) => {
      optionsSeen.push(options);
      return "kept"; // e.g. the job tab is currently focused
    });
    assert.deepEqual(optionsSeen, [overrides.finishedPaneTtlMs === 0 ? { deferClose: false, expectedView: view } : undefined]);
    assert.equal(viewReceipt(dir)?.state, "kept");
  }
});

test("only a real Pi quit requests early cleanup, and only for finished eligible jobs from that host", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = tempDir("psb-");
  const completed = fixture(root);
  const running = fixture(root);
  const legacy = fixture(root, { finishedPaneTtlMs: undefined, keepTab: true });
  const otherHost = fixture(root);
  const unconfirmed = fixture(root);
  for (const run of [completed, running, legacy, unconfirmed]) rememberJobView(run.dir, run.job);
  for (const run of [completed, legacy, otherHost]) writeBuildJson(run.dir, "result.json", result);
  writeBuildJson(unconfirmed.dir, "result.json", { ...result, logSaved: false });

  for (const reason of ["reload", "new", "resume", "fork"]) await closeFinishedJobViewsForSessionShutdown(reason);
  assert.equal(quitRequest(completed.dir), undefined);
  await closeFinishedJobViewsForSessionShutdown("quit");
  assert.ok(quitRequest(completed.dir));
  for (const run of [running, legacy, otherHost, unconfirmed]) assert.equal(quitRequest(run.dir), undefined);
  assert.equal(readBuildJson(running.dir, "cancel.json"), undefined);

  const attempts: Array<boolean | undefined> = [];
  await finalizeBuildView(completed.dir, completed.job, result, async (_dir, _job, _result, options) => {
    attempts.push(options?.deferClose);
    return options?.deferClose ? "kept" : "closed";
  });
  assert.deepEqual(attempts, [true, undefined], "the runner observes a quit request even before installing its watch");
  assert.equal(viewReceipt(completed.dir)?.state, "closed");
});

test("job view tracking recovers from an incompatible host value and survives another reload", async (t) => {
  const root = tempDir("psb-");
  const owned = fixture(root);
  const untracked = fixture(root);
  for (const run of [owned, untracked]) writeBuildJson(run.dir, "result.json", result);

  const slot = Symbol.for(`pi-sigma:job-views:${join(import.meta.dirname, "../..", "runtime", "builds")}`);
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, slot, previous);
    else Reflect.deleteProperty(globalThis, slot);
  });
  Object.defineProperty(globalThis, slot, { configurable: true, writable: true, value: [untracked.dir] });

  const first = await import(`../../runtime/modules/job/retention.ts?generation=${randomUUID()}`);
  first.rememberJobView(owned.dir, owned.job);
  const registry = Reflect.get(globalThis, slot);
  assert.ok(registry instanceof Set);
  assert.deepEqual([...registry], [owned.dir]);
  await first.closeFinishedJobViewsForSessionShutdown("reload");
  assert.equal(quitRequest(owned.dir), undefined);

  const reloaded = await import(`../../runtime/modules/job/retention.ts?generation=${randomUUID()}`);
  await reloaded.closeFinishedJobViewsForSessionShutdown("quit");
  assert.equal(Reflect.get(globalThis, slot), registry, "a healthy registry is reused across reloads");
  assert.ok(quitRequest(owned.dir));
  assert.equal(quitRequest(untracked.dir), undefined, "an incompatible value is not proof of ownership");
});

test("quit rechecks an already-expired owned view once, using its original receipt", async () => {
  const { dir, job } = fixture(tempDir("psb-"));
  rememberJobView(dir, job);
  writeBuildJson(dir, "result.json", result);
  writeBuildJson(dir, "view-result.json", { state: "kept", view });
  let attempts = 0;
  const finish: typeof finishBuildView = async (_dir, _job, _result, options) => {
    assert.deepEqual(options?.expectedView, view);
    assert.ok(options?.signal);
    attempts++;
    return "closed";
  };
  await closeFinishedJobViewsForSessionShutdown("quit", finish);
  await closeFinishedJobViewsForSessionShutdown("quit", finish);
  assert.equal(attempts, 1);
  assert.equal(viewReceipt(dir)?.state, "closed");
});

test("a stale timer cannot close a replacement view or invalidate the saved job result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dir, job } = fixture(tempDir("psb-"));
  writeBuildJson(dir, "result.json", result);
  const done = finalizeBuildView(dir, job, result, async (...args) => {
    return args[3]?.deferClose ? "kept" : finishBuildView(...args);
  });
  await Promise.resolve();
  assert.equal(viewReceipt(dir)?.state, "retained");
  writeBuildJson(dir, "view.json", { ...view, tabId: "w1:t3", paneId: "w1:p3" });
  t.mock.timers.tick(30_000);
  await done;
  assert.equal(viewReceipt(dir)?.state, "unconfirmed");
  const status = readBuildStatus(dir, job);
  assert.match(status.viewNote ?? "", /view changed/);
  assert.equal(status.state, "succeeded");
});
