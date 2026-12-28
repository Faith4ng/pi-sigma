import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBuildTasks } from "../../runtime/modules/job/extension.ts";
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

test("result notices honor continuation opt-out and explicit requests", async (t) => {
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
  const newUserTask = () => hook.get("message_start")!({ message: { role: "user" } }, ctx);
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

  newUserTask();
  await launch(false);
  await finish();
  settle();
  assert.equal(pushes.length, 0, "a run-only request displays a notice but makes no new turn");

  newUserTask();
  idle = false;
  await launch(true);
  await finish();
  assert.equal(pushes.length, 0, "does not interrupt an active turn");
  idle = true;
  settle();
  settle();
  assert.equal(pushes.length, 1, "resumes the original eligible task once");

  newUserTask();
  idle = false;
  await launch(true);
  await finish();
  hook.get("input")!({ source: "interactive" }, ctx);
  idle = true;
  settle();
  assert.equal(pushes.length, 1, "new input invalidates the old continuation");

  newUserTask();
  await launch(true);
  hook.get("input")!({ source: "interactive" }, ctx);
  newUserTask();
  settle();
  const notice = await finish({ ...success, outcome: "failed", exitCode: 17 });
  assert.match(notice, /· failed ·/);
  settle();
  assert.equal(pushes.length, 1, "a superseded build reports its failure without resuming the old task");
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

  const userMessage = () => hook.get("message_start")?.({ message: { role: "user" } }, ctx);
  const startUserRun = () => {
    hook.get("before_agent_start")?.({ messageType: "user" }, ctx);
    userMessage();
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
  await finish();
  settle();
  assert.equal(pushes.length, 1, "a completed job resumes the original task without an explicit flag");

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
    await t.test(`sigma_job started after queued ${streamingBehavior} wakes the agent`, async () => {
      const before = pushes.length;
      idle = false;
      startUserRun();
      hook.get("input")!({ source: "interactive", streamingBehavior }, ctx);
      userMessage(); // Queued input is consumed without starting a new run.
      await start();
      idle = true;
      settle();
      await finish();
      assert.equal(pushes.length, before + 1);
      assert.partialDeepStrictEqual(pushes.at(-1), { options: { triggerTurn: true } });
    });
  }
});
