import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { CHILD_READY_ENTRY, hasChildReadyEntry, type ChildLaunch } from "../../runtime/modules/subagent/child/startup-ready.ts";
import { __testOnly, childEnv, runPaneChild, waitForPaneAgent, writeChildSessionHeader } from "../../runtime/modules/subagent/pane-runner.ts";
import { ROLES, type ChildRunOptions } from "../../runtime/modules/subagent/types.ts";
import type { Herdr } from "../../runtime/sigma/herdr.ts";
import { ChildTranscriptReader } from "../../runtime/sigma/transcript-reader.ts";
import { FileLease } from "../../runtime/sigma/file-lease.ts";
import { tempDir, test } from "../temp-dir.ts";
import { acknowledgeChild } from "./child-ready-fixture.ts";

function fixture() {
  const cwd = tempDir("sigma-launch-");
  const launch: ChildLaunch = { taskId: randomUUID(), attemptId: randomUUID(), sessionId: randomUUID(), launchId: randomUUID() };
  const options: ChildRunOptions = {
    ...launch, role: "explorer", name: "fixture", cwd, sessionDir: cwd, scratchRoot: join(cwd, "scratch"),
    prompt: "fixture", parentSessionPath: join(cwd, "parent.jsonl"), signal: new AbortController().signal, timeoutSeconds: 5,
  };
  const { path } = writeChildSessionHeader(options);
  const reader = new ChildTranscriptReader(cwd, launch.sessionId, path);
  return { cwd, path, launch, options, reader, env: childEnv(options, launch) };
}

function scopedEnv(env: Record<string, string>): () => void {
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test("Pi persists the child startup receipt before any user message, only for its own TUI session", async (t) => {
  const { cwd, path, reader, env, launch } = fixture();
  t.after(scopedEnv({ ...env, PI_SIGMA_VIEW_ONLY: "", PI_OFFLINE: "1" }));
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [join(import.meta.dirname, "../../runtime/child/startup-ready.ts")],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sessionManager = SessionManager.open(path, cwd);
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager, noTools: "builtin" });
  t.after(() => session.dispose());
  const uiContext = { notify() {} } as never;
  await session.bindExtensions({ mode: "rpc", uiContext });
  assert.equal(hasChildReadyEntry((await reader.read()).entries, launch), false);
  await session.bindExtensions({ mode: "tui", uiContext });
  await session.bindExtensions({ mode: "tui", uiContext });
  const { entries } = await reader.read();
  assert.equal(entries.filter((e) => e.customType === CHILD_READY_ENTRY).length, 1);
  assert.equal(entries.some((e) => e.type === "message"), false);
  assert.equal(hasChildReadyEntry(entries, launch), true);
  for (const key of Object.keys(launch)) {
    assert.equal(hasChildReadyEntry(entries, { ...launch, [key]: randomUUID() }), false, key);
  }
});

test("idle frames, mismatched metadata and an old receipt cannot unlock a new attempt", async () => {
  const { cwd, path, env, reader, launch } = fixture();
  acknowledgeChild(cwd, { ...env, PI_SIGMA_LAUNCH_ID: "previous" });
  const expected = { ...launch, tabId: "tab", sessionPath: path, reader };
  let polls = 0;
  const herdr = { async getAsync() {
    polls++;
    if (polls === 3) acknowledgeChild(cwd, env);
    return {
      pane_id: "pane", tab_id: "tab", agent_status: "idle", interactive_ready: polls === 3 ? false : undefined,
      agent_session: polls === 4 ? { kind: "id", value: "wrong-session" } : undefined,
    };
  } } as unknown as Herdr;
  const result = await waitForPaneAgent(herdr, "pane", 5_000, undefined, expected);
  assert.equal(result.ready, true);
  assert.equal(polls, 6, "only two matching idle samples after the wrong session qualify");
});

test("an unacknowledged child times out without treating bare idle as success", async () => {
  const { path, reader, launch } = fixture();
  const herdr = { getAsync: async () => ({ agent_status: "idle" }) } as unknown as Herdr;
  const result = await waitForPaneAgent(herdr, "pane", 450, undefined, { ...launch, tabId: "tab", sessionPath: path, reader });
  assert.equal(result.ready, false);
  assert.deepEqual(result.observed, ["idle"]);
});

test("cancelling a child without a matching receipt closes its tab and releases the transcript without prompting", async (t) => {
  const { cwd, options, path, env } = fixture();
  t.after(scopedEnv({ PI_SIGMA_PANE_LAUNCH: "run", PI_SIGMA_TMP_ROOT: cwd }));
  const controller = new AbortController();
  acknowledgeChild(cwd, env); // same transcript, older launch
  let polls = 0, prompts = 0, closes = 0;
  __testOnly.herdrFactory = () => ({
    available: true, context: {}, snapshotAsync: async () => ({ panes: [] }), listTabsAsync: async () => [], listAgentsAsync: async () => [],
    owned: { claimTab() {}, releaseTab() {} },
    createChildTabAsync: async () => ({ tab: { tab_id: "w1:t2" }, pane: { pane_id: "w1:p2" } }),
    runInPaneUntil: async () => true, runInPaneAsync: async () => {},
    getAsync: async () => {
      if (++polls === 3) controller.abort();
      return { agent_status: "idle", interactive_ready: true, agent_session: { kind: "path", value: path } };
    },
    promptAsync: async () => { prompts++; },
    closeTabAsync: async () => { closes++; },
  }) as unknown as Herdr;
  __testOnly.socketFactory = () => assert.fail("a missing receipt must stop setup before subscription");
  t.after(() => { __testOnly.herdrFactory = null; __testOnly.socketFactory = null; });
  const result = await runPaneChild({ ...options, resumeSessionPath: path, signal: controller.signal });
  assert.equal(result.cancelled, true, result.error);
  assert.equal(prompts, 0);
  assert.equal(closes, 1);
  FileLease.acquire("transcript writer", path).release();
});

for (const [index, role] of ROLES.entries()) {
  test(`${role} waits for the new receipt before its only prompt, including on resume`, async (t) => {
    const { cwd, path, env, options } = fixture();
    const controller = new AbortController();
    const mode = index === 1 ? "start" : "run";
    t.after(scopedEnv({ PI_SIGMA_PANE_LAUNCH: mode, PI_SIGMA_TMP_ROOT: cwd }));
    acknowledgeChild(cwd, env);
    let current!: Record<string, string>;
    let polls = 0, prompts = 0, closes = 0;
    const agent = { pane_id: "w1:p1", tab_id: "w1:t1", agent_status: "idle", agent_session: { kind: "path", value: path } };
    __testOnly.herdrFactory = () => ({
      available: true, context: {}, snapshotAsync: async () => ({ panes: [] }), listTabsAsync: async () => [], listAgentsAsync: async () => [],
      owned: { claimTab() {}, releaseTab() {} },
      createChildTabAsync: async ({ env }: { env: Record<string, string> }) => {
        current = env;
        return { tab: { tab_id: agent.tab_id }, pane: { pane_id: agent.pane_id } };
      },
      runInPaneUntil: async () => true, runInPaneAsync: async () => {},
      startAgentAsync: async () => ({ agent, argv: [] }), processInfoAsync: async () => ({}),
      getAsync: async () => {
        if (++polls === 3) acknowledgeChild(cwd, current);
        return agent;
      },
      promptAsync: async () => { prompts++; controller.abort(); },
      closeTabAsync: async () => { closes++; },
    }) as unknown as Herdr;
    __testOnly.socketFactory = () => ({ connect: async () => {}, subscribe: async () => {}, on() {}, watch() {}, prime() {}, close() {} }) as never;
    t.after(() => { __testOnly.herdrFactory = null; __testOnly.socketFactory = null; });
    const result = await runPaneChild({ ...options, role, resumeSessionPath: path, signal: controller.signal });
    assert.equal(result.cancelled, true, result.error);
    assert.notEqual(current.PI_SIGMA_LAUNCH_ID, env.PI_SIGMA_LAUNCH_ID);
    assert.equal(polls, 3);
    assert.equal(prompts, 1);
    assert.equal(closes, 1);
  });
}
