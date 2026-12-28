import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, tempDir } from "../temp-dir.ts";
import { Herdr } from "../../runtime/sigma/herdr.ts";
import { paneChildTabExists, paneRunTarget, requestDeadChildTabSweep, sweepDeadChildTabs, closeRetainedChildTabsOnExit, __test__ } from "../../runtime/modules/subagent/pane-runner.ts";
import { claimTab, readTabClaim, tabClaimsDir } from "../../runtime/sigma/tab-claims.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve: (value: T) => resolve(value) };
}
function isolate(t: { after: (fn: () => void) => void }) {
  const previous = process.env.PI_SIGMA_TMP_ROOT;
  process.env.PI_SIGMA_TMP_ROOT = tempDir("sigma-async-cleanup-");
  __test__.resetChildTabReaping();
  t.after(() => {
    __test__.resetChildTabReaping();
    if (previous === undefined) delete process.env.PI_SIGMA_TMP_ROOT; else process.env.PI_SIGMA_TMP_ROOT = previous;
  });
}

test("UI, notification, supervision and session deletion production paths never invoke sync Herdr", () => {
  for (const file of ["main.ts", "sigma/tasks.ts", "modules/subagent/pane-runner.ts", "modules/subagent/picker.ts",
    "modules/subagent/live-viewer.ts", "modules/subagent/extension.ts"]) {
    const source = readFileSync(join(import.meta.dirname, "../../runtime", file), "utf8");
    assert.doesNotMatch(source, /\b(?:herdr|retained\.herdr)\.(?:get|snapshot|listAgents|listTabs|listAllTabs|findTabByLabel|processInfo|createChildTab|closeTab|focusTab|renamePane|interrupt|readAgent)\(/, file);
    assert.doesNotMatch(source, /new Herdr\(detectContext\(\)\)\.notify\(/, file);
  }
});

test("stalled liveness uses a single async workspace probe and unknown on a cold cache", async (t) => {
  const original = { ...process.env };
  Object.assign(process.env, { HERDR_ENV: "1", HERDR_SOCKET_PATH: join(tempDir("sigma-liveness-"), "fake.sock"), HERDR_WORKSPACE_ID: "fixture-workspace" });
  t.after(() => { for (const key of ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_WORKSPACE_ID"]) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  } });
  const held = deferred<any[]>(); let probes = 0;
  t.mock.method(Herdr.prototype, "listTabs", () => { throw new Error("sync liveness"); });
  t.mock.method(Herdr.prototype, "listTabsAsync", () => { probes++; return held.promise; });
  for (let i = 0; i < 100; i++) assert.equal(paneChildTabExists("explorer", "fixture-task"), undefined);
  assert.equal(probes, 1);
  held.resolve([{ label: paneRunTarget("explorer", "fixture-task").label }]); await delay(0);
  assert.equal(paneChildTabExists("explorer", "fixture-task"), true);
  assert.equal(paneChildTabExists("explorer", "other-task"), false);
});

test("a delayed sweep stays coalesced until its async work completes", async (t) => {
  isolate(t);
  const held = deferred<any>(); let probes = 0;
  const options = { schedule: (fn: () => void) => { fn(); return { unref() {} } as never; },
    throttleMs: 0, herdrFactory: () => ({ available: true,
      snapshotAsync: () => { probes++; return held.promise; }, listTabsAsync: async () => [], listAllTabsAsync: async () => [] }) as never };
  assert.equal(requestDeadChildTabSweep(options), true);
  await delay(20);
  assert.equal(requestDeadChildTabSweep(options), false); assert.equal(probes, 1);
  held.resolve({ panes: [] }); await delay(0);
  assert.equal(__test__.childTabsSwept(), true);
});

test("a process-info failure is unknown and cannot authorize tab deletion", async (t) => {
  isolate(t);
  mkdirSync(tabClaimsDir(), { recursive: true });
  writeFileSync(join(tabClaimsDir(), "fixture-tab.json"), JSON.stringify({ pid: 999999, tabId: "fixture-tab", claimedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10000).toISOString() }));
  let closes = 0, inspected = 0;
  const owned = new Herdr({ available: false }).owned;
  const herdr = { available: true, owned,
    snapshotAsync: async () => ({ panes: [{ pane_id: "fixture-pane", tab_id: "fixture-tab" }] }),
    listTabsAsync: async () => [{ tab_id: "fixture-tab", label: "σ explorer" }],
    listAllTabsAsync: async () => [{ tab_id: "fixture-tab" }],
    processInfoAsync: async () => { inspected++; throw new Error("slow/unavailable backend"); },
    closeTabAsync: async () => { closes++; } } as never;
  const result = await sweepDeadChildTabs(herdr);
  assert.equal(inspected, 1); assert.equal(closes, 0); assert.equal(result.kept.length, 1);
  assert.ok(readTabClaim("fixture-tab")); assert.equal(owned.ownsPane("fixture-pane"), false);
});

test("an asynchronous sweep cannot reclaim this parent's newly created tab before Pi starts", async (t) => {
  isolate(t); claimTab("fixture-tab", { ttlMs: 10000 });
  let closes = 0;
  const herdr = { available: true,
    snapshotAsync: async () => ({ panes: [{ pane_id: "fixture-pane", tab_id: "fixture-tab" }] }),
    listTabsAsync: async () => [{ tab_id: "fixture-tab", label: "σ explorer" }],
    listAllTabsAsync: async () => [{ tab_id: "fixture-tab" }],
    processInfoAsync: async () => ({ name: "bash" }), closeTabAsync: async () => { closes++; } } as never;
  assert.equal((await sweepDeadChildTabs(herdr)).closed.length, 0);
  assert.equal(closes, 0); assert.ok(readTabClaim("fixture-tab"));
});

test("overlapping TTL and host quit perform one close and release one writer", async (t) => {
  isolate(t);
  const held = deferred<any>(); let reads = 0, closes = 0, releases = 0;
  const herdr = { available: true, getAsync: () => { reads++; return held.promise; }, closeTabAsync: async () => { closes++; } } as never;
  __test__.retainFinishedChildTab(herdr, "fixture-agent", "fixture-tab", 5, undefined, { releaseWriter: () => releases++ });
  await delay(20);
  const quit = closeRetainedChildTabsOnExit();
  assert.equal(reads, 1); assert.equal(releases, 0);
  held.resolve({ agent_status: "idle" }); await quit;
  assert.equal(closes, 1); assert.equal(releases, 1); assert.equal(__test__.retainedChildTabCount(), 0);
});

test("an old TTL observation cannot close or release a replacement retained epoch", async (t) => {
  isolate(t);
  const held = deferred<any>(); let closes = 0, newReleases = 0;
  const herdr = { available: true, getAsync: () => held.promise, closeTabAsync: async () => { closes++; } } as never;
  __test__.retainFinishedChildTab(herdr, "old-agent", "fixture-tab", 5);
  await delay(20);
  __test__.retainFinishedChildTab(herdr, "new-agent", "fixture-tab", 10000, undefined, { releaseWriter: () => newReleases++ });
  held.resolve({ agent_status: "idle" }); await delay(0);
  assert.equal(closes, 0); assert.equal(newReleases, 0); assert.equal(__test__.retainedChildTabCount(), 1);
});
