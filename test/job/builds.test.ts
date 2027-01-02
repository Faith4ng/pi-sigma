import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, { chmodSync, mkdirSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBuildTasks } from "../../runtime/modules/job/extension.ts";
import { saveForReload } from "../../runtime/modules/job/subscriptions.ts";
import { claimBuildStart, createBuildDir, jobKind, listBuilds, ownedJob, readBuildStatus, sessionName, taskRoot, writeBuildJson, type BuildJob, type BuildOwner, type BuildResult, type BuildStatus } from "../../runtime/modules/job/store.ts";
import { canAutoCloseBuildView, findExecutable, requestBuildCancel } from "../../runtime/modules/job/terminal.ts";
import { hostState } from "../../runtime/sigma/host-runtime.ts";
import { loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";
import { isolateAgentDir, resetSettingsFile } from "../isolate-agent-dir.ts";
import { tempDir, test } from "../temp-dir.ts";

isolateAgentDir();

const success: BuildResult = { outcome: "succeeded", startedAt: 10, finishedAt: 20, exitCode: 0, signal: null, logSaved: true };

function jobFixture(root: string, owner: BuildOwner, overrides: Pick<BuildJob, "kind" | "finishedPaneTtlMs"> = {}) {
  const id = randomUUID();
  const dir = createBuildDir(root, id);
  const job: BuildJob = {
    version: 1, id, owner, cwd: root, argv: ["true"], title: "test build", createdAt: Date.now(), deadlineAt: Date.now() + 20_000,
    tmux: "/example/tmux", herdr: { binary: "/example/herdr", socket: "/example/herdr.sock", identity: "fixture" },
    ...overrides,
  };
  writeBuildJson(dir, "job.json", job);
  return { dir, job };
}

test("build state belongs to its originating Pi session, starts only once, and uses the recorded result", () => {
  const root = tempDir("psb-");
  const owner = { sessionId: "origin", sessionFile: join(root, "origin.jsonl") };
  const other = { ...owner, sessionId: "fork" };
  const { dir, job } = jobFixture(root, owner);
  assert.equal(readBuildStatus(dir, job).state, "submitted");
  assert.throws(() => ownedJob(root, job.id, other), /does not belong/);
  assert.throws(() => ownedJob(root, "../origin", owner), /full Pi Sigma build ID/);
  assert.deepEqual(listBuilds(root, other), []);
  claimBuildStart(dir);
  assert.throws(() => claimBuildStart(dir), { code: "EEXIST" });
  assert.equal(readBuildStatus(dir, job).state, "running");
  assert(requestBuildCancel(root, job.id, owner));
  assert.equal(readBuildStatus(dir, job).state, "cancelling");
  writeBuildJson(dir, "result.json", { ...success, outcome: "failed", exitCode: 17 });
  assert.equal(listBuilds(root, owner)[0]?.result?.exitCode, 17);
  assert(!requestBuildCancel(root, job.id, owner));
});

test("job manifests default to builds and expose their own root and tmux session", () => {
  const root = tempDir("psb-");
  const owner = { sessionId: "origin", sessionFile: join(root, "origin.jsonl") };
  const legacy = jobFixture(root, owner);
  assert.equal(jobKind(legacy.job), "build");
  assert.equal(sessionName(legacy.job), "build");
  assert.match(taskRoot("build"), /\/builds$/);
  assert.match(taskRoot("job"), /\/jobs$/);
  const job = { ...legacy.job, kind: "job" as const };
  assert.equal(jobKind(job), "job");
  assert.equal(sessionName(job), "job");
});

test("auto-close requires recorded output, an actual outcome, and definitely unfocused tab", () => {
  const view = { tabId: "w1:t2", paneId: "w1:p2", workspaceId: "w1", label: "fixture" };
  assert(canAutoCloseBuildView(false, view, success, 10));
  assert(canAutoCloseBuildView(false, view, { ...success, outcome: "failed", exitCode: 17 }, 10));
  assert(!canAutoCloseBuildView(true, view, success, 10));
  assert(!canAutoCloseBuildView(undefined, view, success, 10));
  assert(!canAutoCloseBuildView(false, view, { ...success, logSaved: false }, 10));
  assert(!canAutoCloseBuildView(false, view, { ...success, outcome: "unknown" }, 10));
  assert(!canAutoCloseBuildView(false, view, { ...success, outcome: "not_started" }, 10));
  assert(!canAutoCloseBuildView(false, { ...view, openingUntil: 11 }, success, 10));
  assert(canAutoCloseBuildView(false, { ...view, openingUntil: 11 }, success, 12));
});

test("a bad configured tmux path is an error, never a silent PATH fallback", () => {
  assert.throws(() => findExecutable("tmux", "tmux"), /executable absolute path/);
  assert.throws(() => findExecutable("tmux", "/nonexistent/sigma-tmux"), /executable absolute path/);
  assert.match(findExecutable("tmux", process.execPath), /^\//);
});

test("Linux ledgers require private owned directories, exclusive creation and private records", () => {
  const root = tempDir("psb-");
  const state = join(root, "state");
  const alias = join(root, "alias");
  mkdirSync(state);
  chmodSync(state, 0o750);
  assert.throws(() => createBuildDir(state, randomUUID()), /private directory owned by this user/);
  chmodSync(state, 0o700);
  symlinkSync(state, alias);
  assert.throws(() => createBuildDir(alias, randomUUID()), /private directory owned by this user/);
  assert.deepEqual(readdirSync(state), []);
  const owner = { sessionId: "origin", sessionFile: join(root, "parent.jsonl") };
  const { dir, job } = jobFixture(state, owner);
  assert.equal(statSync(dir).uid, process.getuid!());
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "job.json")).mode & 0o777, 0o600);
  assert.throws(() => createBuildDir(state, job.id), { code: "EEXIST" });
  chmodSync(dir, 0o755);
  assert.throws(() => ownedJob(state, job.id, owner), /private directory owned by this user/);
  assert.deepEqual(listBuilds(state, owner), []);
});

for (const kind of ["build", "job"] as const) {
  test(`${kind}: dependencies gate launches, never session-owned saved results`, async (t) => {
    const state = tempDir("psb-");
    const old = new Map(["XDG_STATE_HOME", "PATH", "HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_WORKSPACE_ID", "PI_SIGMA_CHILD"]
      .map(key => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of old) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
    process.env.XDG_STATE_HOME = state;
    process.env.PATH = state;
    delete process.env.HERDR_ENV;
    delete process.env.PI_SIGMA_CHILD;
    const root = taskRoot(kind);
    const owner = { sessionId: "origin", sessionFile: join(state, "origin.jsonl") };
    const { dir, job } = jobFixture(root, owner, { kind });
    writeBuildJson(dir, "result.json", success);

    let readable = false;
    const readFile = fs.readFileSync;
    t.mock.method(fs, "readFileSync", ((path, ...args) => {
      if (!readable && path === `/proc/${process.pid}/stat`) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return Reflect.apply(readFile, fs, [path, ...args]);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    let tool: any;
    const hooks = new Map<string, (...args: any[]) => void>();
    const notices: string[] = [];
    const board = registerBuildTasks({
      on(name: string, handler: (...args: any[]) => void) { hooks.set(name, handler); },
      registerTool(value: unknown) { tool = value; },
    } as never, undefined, kind);
    const ctx = {
      hasUI: true, ui: { notify(text: string) { notices.push(text); } },
      sessionManager: { getSessionFile: () => owner.sessionFile, getSessionId: () => owner.sessionId },
    } as unknown as ExtensionContext;
    saveForReload(kind, {
      owner, generation: 1, eligible: false, pending: new Map(),
      watching: new Map([[job.id, { generation: 1, continueAfter: false }]]),
    });
    hooks.get("session_start")!({ reason: "reload" }, ctx);
    t.after(() => hooks.get("session_shutdown")!({ reason: "switch" }));
    await nextTurn();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /succeeded/);
    await board.select(ctx as never, job.id);
    assert.match(notices[1], /succeeded[\s\S]*readable \/proc/);
    const call = (args: object) => tool.execute("fixture", args, undefined, undefined, ctx);
    const denied = async (reason: RegExp) => {
      const result = await call({ action: "start", cwd: state, argv: ["true"], timeoutSeconds: 5 });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, reason);
      assert.deepEqual(readdirSync(root), [job.id], "refusal must precede submission");
      assert.deepEqual((await call({ action: "status", id: job.id })).details.status?.result, success);
      assert.deepEqual(board.list(ctx).map(row => row.id), [job.id]);
    };
    await denied(/readable \/proc.*nothing was started/);
    readable = true; // A transient failure at registration must not permanently disable launches.
    await denied(/tmux was not found on PATH.*builds\.tmuxPath/);
    symlinkSync(process.execPath, join(state, "tmux")); // discoverable but never launched
    await denied(/HERDR_ENV.*nothing was started/i);
    process.env.HERDR_ENV = "1";
    delete process.env.HERDR_SOCKET_PATH;
    await denied(/HERDR_SOCKET_PATH.*nothing was started/i);
    process.env.HERDR_SOCKET_PATH = join(state, "missing.sock");
    process.env.HERDR_WORKSPACE_ID = " ";
    await denied(/HERDR_WORKSPACE_ID.*nothing was started/i);
    owner.sessionId = "foreign";
    assert.deepEqual(board.list(ctx), []);
    assert.match((await call({ action: "status", id: job.id })).content[0].text, /does not belong/);
  });
}

test("sigma_build: results honor opt-out and survive intervening user messages", async (t) => {
  const root = tempDir("psb-");
  const owner = { sessionId: "origin", sessionFile: join(root, "origin.jsonl") };
  const events = new EventEmitter();
  const hook = new Map<string, (...args: any[]) => void>();
  const pushes: unknown[] = [];
  let execute: (...args: any[]) => Promise<{ isError?: boolean }>;
  let last: ReturnType<typeof jobFixture>;
  let idle = true;
  const ctx = {
    hasUI: true, sessionManager: { getSessionFile: () => owner.sessionFile, getSessionId: () => owner.sessionId },
    isIdle: () => idle, hasPendingMessages: () => false, ui: { notify: (text: string) => events.emit("notice", text) },
  } as unknown as ExtensionContext;
  registerBuildTasks({
    on: (name: string, fn: (...args: any[]) => void) => hook.set(name, fn),
    registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; },
    sendMessage: (message: unknown, options: unknown) => { pushes.push({ message, options }); },
  } as unknown as ExtensionAPI, {
    root: () => root,
    launch: async (_root, launchOwner) => (last = jobFixture(root, launchOwner)),
  });
  t.after(() => hook.get("session_shutdown")?.());
  hook.get("session_start")!({}, ctx);
  const userMessage = (text = "Start a build") => {
    hook.get("input")?.({ source: "interactive", text }, ctx);
    hook.get("message_start")!({ message: { role: "user", content: text } }, ctx);
  };
  const settle = () => hook.get("agent_settled")!({ aborted: false }, ctx);

  async function launch(continueAfter: boolean) {
    assert(!(await execute("fixture", { action: "start", cwd: root, argv: ["true"], timeoutSeconds: 20, continueAfter }, undefined, undefined, ctx)).isError);
  }

  async function finish(result: BuildResult = success): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const notice = once(events, "notice", { signal: controller.signal });
      writeBuildJson(last.dir, "result.json", result);
      const [text] = await notice;
      assert.ok(text.split("\n").includes(`Exit: ${result.exitCode}`), text);
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  userMessage();
  await launch(false);
  await finish();
  settle();
  assert.equal(pushes.length, 0, "a run-only request displays a notice but makes no new turn");

  userMessage();
  idle = false;
  await launch(true);
  await finish();
  assert.equal(pushes.length, 0, "does not interrupt an active turn");
  idle = true;
  settle();
  settle();
  assert.equal(pushes.length, 1, "resumes the original eligible task once");

  userMessage();
  idle = false;
  await launch(true);
  await finish();
  userMessage("How is the build going?");
  idle = true;
  settle();
  settle();
  assert.equal(pushes.length, 2, "a progress question preserves the pending result");

  userMessage();
  await launch(true);
  userMessage("Only report the result; skip the next step.");
  settle();
  const notice = await finish({ ...success, outcome: "failed", exitCode: 17 });
  assert.match(notice, /· failed ·/);
  settle();
  assert.equal(pushes.length, 3, "the running build still reports its failure once after a change of instructions");
});

test("sigma_job honors continuation options and retains its receipt and wakeup if tracking fails", async (t) => {
  const settings = loadSettings().settings;
  settings.panes.finishedPaneTtlMs = 30_000;
  t.after(resetSettingsFile);
  assert(saveSettings(settings));
  const root = tempDir("psb-");
  const owner = { sessionId: "origin", sessionFile: join(root, "origin.jsonl") };
  const events = new EventEmitter();
  const hook = new Map<string, (...args: any[]) => void>();
  const pushes: unknown[] = [];
  let execute: (...args: any[]) => Promise<{ isError?: boolean; details: { status?: BuildStatus }; content: { text: string }[] }>;
  let last: ReturnType<typeof jobFixture>;
  let idle = true;
  const launchedDirs: string[] = [];
  const views = hostState(`job-views:${join(import.meta.dirname, "../..", "runtime", "builds")}`, () => new Set<string>());
  const ctx = {
    hasUI: true, sessionManager: { getSessionFile: () => owner.sessionFile, getSessionId: () => owner.sessionId },
    isIdle: () => idle, hasPendingMessages: () => false, ui: { notify: (text: string) => events.emit("notice", text) },
  } as unknown as ExtensionContext;
  registerBuildTasks({
    on: (name: string, fn: (...args: any[]) => void) => hook.set(name, fn),
    registerTool: (tool: { execute: typeof execute; parameters: { properties: object } }) => {
      assert(!Object.hasOwn(tool.parameters.properties, "keepTab"), "new jobs cannot permanently pin a tab");
      execute = tool.execute;
    },
    sendMessage: (message: unknown, options: unknown) => { pushes.push({ message, options }); },
  } as unknown as ExtensionAPI, {
    root: () => root,
    launch: async (_root, launchOwner, input) => {
      assert.equal(input.finishedPaneTtlMs, 30_000, "sigma_job uses the shared retention setting");
      assert.equal(input.keepTab, false);
      last = jobFixture(root, launchOwner, { kind: "job", finishedPaneTtlMs: input.finishedPaneTtlMs });
      launchedDirs.push(last.dir);
      return last;
    },
  }, "job");
  t.after(() => {
    hook.get("session_shutdown")?.({ reason: "reload" });
    for (const dir of launchedDirs) views.delete(dir);
  });
  hook.get("session_start")!({}, ctx);

  const userMessage = (content?: string) => hook.get("message_start")!({ message: { role: "user", content } }, ctx);
  const startUserRun = (text = "Start a job") => {
    hook.get("input")?.({ source: "interactive", text }, ctx);
    hook.get("before_agent_start")?.({ messageType: "user", prompt: text }, ctx);
    userMessage(text);
  };
  const settle = () => hook.get("agent_settled")!({ aborted: false }, ctx);

  async function start(continueAfter?: boolean) {
    const receipt = await execute("fixture", { action: "start", cwd: root, argv: ["true"], timeoutSeconds: 20, continueAfter }, undefined, undefined, ctx);
    assert.equal(receipt.isError, false);
    assert.equal(receipt.details.status?.id, last.job.id);
    assert.equal(receipt.details.status?.state, "submitted");
    return receipt;
  }

  async function finish() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const notice = once(events, "notice", { signal: controller.signal });
      writeBuildJson(last.dir, "result.json", success);
      await notice;
    } finally {
      clearTimeout(timer);
    }
  }

  startUserRun();
  await start();
  settle();
  for (const text of ["How is the job going?", "What does HTTP 304 mean?"]) {
    startUserRun(text);
    settle();
  }
  assert.equal(pushes.length, 0);
  await finish();
  settle();
  assert.equal(pushes.length, 1, "a successful job wakes the parent once by default after two intervening turns");
  assert.partialDeepStrictEqual(pushes[0], { options: { triggerTurn: true } });

  startUserRun();
  await start(false);
  await finish();
  settle();
  assert.equal(pushes.length, 1, "continueAfter:false keeps the job display-only");

  const track = t.mock.method(views, "add", () => { throw new Error("fixture cannot track this view"); });
  startUserRun();
  idle = false;
  const receipt = await start();
  await finish();
  settle();
  assert.match(receipt.content[0]?.text ?? "", /runner retention still applies/);
  assert.equal(launchedDirs.length, 3, "the failed tracking did not launch another job");
  assert.equal(track.mock.callCount(), 1);
  assert.equal(pushes.length, 1, "the completed job does not interrupt the original turn");
  idle = true;
  settle();
  settle();
  assert.equal(pushes.length, 2, "the job with a view-tracking failure still wakes the original task once");
  const status = receipt.details.status;
  assert.ok(status);
  assert.ok(JSON.stringify(pushes.at(-1)).includes(status.id));
  track.mock.restore();

  for (const streamingBehavior of ["steer", "followUp"]) {
    await t.test(`sigma_job: jobs started before and after queued ${streamingBehavior} both wake the agent`, async () => {
      const before = pushes.length;
      idle = false;
      startUserRun();
      await start();
      hook.get("input")?.({ source: "interactive", streamingBehavior }, ctx);
      await finish();
      userMessage(); // Queued input is consumed without starting a new run.
      await start();
      assert.equal(pushes.length, before);
      idle = true;
      settle();
      assert.equal(pushes.length, before + 1);
      await finish();
      settle();
      assert.equal(pushes.length, before + 2);
      assert.partialDeepStrictEqual(pushes.at(-1), { options: { triggerTurn: true } });
    });
  }
});
