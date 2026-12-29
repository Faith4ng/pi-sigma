import assert from "node:assert/strict";
import { stubHerdrCli } from "../herdr-fixture.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, tempDir } from "../temp-dir.ts";
import { Herdr, herdrAvailability, herdrCliAsync, statusAsync } from "../../runtime/sigma/herdr.ts";
import { paneBackendAvailable } from "../../runtime/modules/subagent/pane-runner.ts";

test("low-frequency topology, handover, interruption, status and notification CLI calls never block input", async (t) => {
  stubHerdrCli(t, `setTimeout(() => {
    const a=process.argv.slice(2);
    const result = a[0]==='status' ? {client:{protocol:22},server:{running:true,protocol:22,compatible:true}}
      : a[1]==='create' ? {tab:{tab_id:'fixture-tab',workspace_id:'fixture-workspace'},
        root_pane:{pane_id:'fixture-pane',tab_id:'fixture-tab',workspace_id:'fixture-workspace'}}
      : a[1]==='process-info' ? {process_info:{foreground_process_group_id:123,foreground_processes:[{name:'pi'}]}}
      : a[0]==='agent' && a[1]==='list' ? {agents:[]}
      : a[1]==='list' ? {tabs:[{tab_id:'fixture-tab',label:'fixture'}]} : {};
    process.stdout.write(a[1]==='read' ? 'fixture tail' : JSON.stringify(result));
  }, 40);`);
  const herdr = new Herdr({ available: true, workspaceId: "fixture-workspace" });
  let beats = 0; const timer = setInterval(() => beats++, 5);
  try {
    assert.equal((await statusAsync()).serverRunning, true);
    const created = await herdr.createChildTabAsync({ label: "fixture", cwd: "/tmp" });
    assert.equal(created.pane.pane_id, "fixture-pane");
    await herdr.renamePaneAsync("fixture-pane", "fixture");
    await herdr.focusTabAsync("fixture-tab");
    assert.equal((await herdr.findTabByLabelAsync("fixture"))?.tab_id, "fixture-tab");
    assert.equal((await herdr.listAllTabsAsync()).length, 1);
    assert.deepEqual(await herdr.listAgentsAsync(), []);
    assert.equal((await herdr.processInfoAsync("fixture-pane")).pid, 123);
    await herdr.interruptAsync("fixture-agent");
    assert.equal(await herdr.readAgentAsync("fixture-agent"), "fixture tail");
    await herdr.notifyAsync("fixture");
    await herdr.closeTabAsync("fixture-tab");
    assert.ok(beats >= 40, `only ${beats} heartbeat(s)`);
    await assert.rejects(herdr.renamePaneAsync("fixture-pane", "not-owned"), /not created/);
  } finally { clearInterval(timer); }
});

test("sync and async creation never adopt a mismatched, missing or parent identity", async (t) => {
  const dir = tempDir("sigma-create-receipt-");
  const file = join(dir, "receipt.json");
  stubHerdrCli(t, `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(file)}))`);
  const herdr = new Herdr({ available: true, workspaceId: "home", tabId: "parent", paneId: "parent-pane" });
  const spec = { label: "fixture", cwd: dir, workspaceId: "target" };
  const tab = { tab_id: "child", workspace_id: "target" };
  const pane = { pane_id: "child-pane", tab_id: "child", workspace_id: "target" };
  for (const [badTab, badPane] of [
    [{ ...tab, tab_id: "parent" }, { ...pane, tab_id: "parent" }],
    [tab, { ...pane, pane_id: "parent-pane" }],
    [tab, { ...pane, tab_id: "unrelated" }],
    [tab, { ...pane, workspace_id: "home" }],
    [{ ...tab, workspace_id: "home" }, pane],
    [tab, { ...pane, pane_id: " " }],
    [tab, { pane_id: "child-pane" }],
  ]) {
    writeFileSync(file, JSON.stringify({ tab: badTab, root_pane: badPane }));
    assert.throws(() => herdr.createChildTab(spec), { code: "bad_result" });
    await assert.rejects(herdr.createChildTabAsync(spec), { code: "bad_result" });
    assert.deepEqual(herdr.owned.list(), { panes: [], tabs: [] });
  }
  writeFileSync(file, JSON.stringify({ tab, root_pane: pane }));
  const created = herdr.createChildTabAsync(spec);
  spec.workspaceId = "changed-while-waiting";
  assert.deepEqual(await created, { tab, pane });
  assert.deepEqual(herdr.owned.list(), { tabs: ["child"], panes: ["child-pane"] });
});

test("async status preserves legacy text fallback and reports from nonzero exits", async (t) => {
  stubHerdrCli(t, `setTimeout(() => {
    if(process.argv.includes('--json')) { process.stderr.write('{"error":{"code":"unsupported_flag"}}'); process.exitCode=1; }
    else { process.stdout.write('client:\\n  protocol: 20\\n\\nserver:\\n  status: running\\n  protocol: 20\\n  compatible: yes\\n'); process.exitCode=1; }
  }, 30);`);
  const result = await statusAsync();
  assert.equal(result.serverRunning, true); assert.equal(result.serverProtocol, 20);
});

test("a running server with a supported protocol must also confirm CLI compatibility", async (t) => {
  const file = join(tempDir("sigma-status-"), "status.json");
  stubHerdrCli(t, `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(file)}))`);
  const context = { available: true, workspaceId: "test" };
  const server = { running: true, protocol: 22, compatible: true };
  for (const [changes, reason] of [
    [{ running: false }, /not running/], [{ compatible: false }, /incompatible/], [{ protocol: 999 }, /protocol 999/],
  ] as const) {
    writeFileSync(file, JSON.stringify({ client: { protocol: 22 }, server: { ...server, ...changes } }));
    const check = await herdrAvailability(context);
    assert.equal(check.available, false);
    assert.match(check.reason!, reason);
  }
  writeFileSync(file, JSON.stringify({ client: { protocol: 22 }, server }));
  assert.deepEqual(await herdrAvailability(context), { available: true });
});

test("cancellation aborts the dispatch gate rather than waiting for both status probes", async (t) => {
  stubHerdrCli(t, `setTimeout(()=>{},10000);`);
  const previous = { env: process.env.HERDR_ENV, socket: process.env.HERDR_SOCKET_PATH, workspace: process.env.HERDR_WORKSPACE_ID };
  process.env.HERDR_WORKSPACE_ID = "fixture-workspace";
  process.env.HERDR_ENV = "1"; process.env.HERDR_SOCKET_PATH = "/tmp/fixture-not-a-live-socket";
  t.after(() => {
    if (previous.env === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = previous.env;
    if (previous.socket === undefined) delete process.env.HERDR_SOCKET_PATH; else process.env.HERDR_SOCKET_PATH = previous.socket;
    if (previous.workspace === undefined) delete process.env.HERDR_WORKSPACE_ID; else process.env.HERDR_WORKSPACE_ID = previous.workspace;
  });
  const controller = new AbortController();
  const check = assert.rejects(paneBackendAvailable(controller.signal), /abort/i);
  await delay(50); controller.abort(); await check;
});

test("snapshot and screen polling leave the event loop responsive while the CLI is slow", async (t) => {
  stubHerdrCli(t, `setTimeout(() => {
    if(process.argv[2] === 'api') process.stdout.write(JSON.stringify({snapshot:{panes:[{pane_id:'fixture-pane'}]}}));
    else process.stdout.write('中文🙂\\n');
  }, 100);`);
  const herdr = new Herdr({ available: true }); herdr.owned.claimPane("fixture-pane");
  let beats = 0;
  const timer = setInterval(() => beats++, 5);
  try {
    assert.deepEqual(await herdr.snapshotAsync(), { panes: [{ pane_id: "fixture-pane" }] });
    assert.equal(await herdr.isPaneLiveAsync("fixture-pane"), true);
    assert.equal(await herdr.isPaneLiveAsync("absent-pane"), false);
    assert.equal(await herdr.readPaneAsync("fixture-pane"), "中文🙂");
    assert.ok(beats >= 5, `only ${beats} heartbeat(s): repeated reads must not block TUI input`);
  } finally { clearInterval(timer); }
});

test("cancelling an in-flight asynchronous CLI kills the test process and preserves the abort reason", async (t) => {
  const root = tempDir("sigma-cli-cancel-"), marker = join(root, "pid");
  stubHerdrCli(t, `require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid)); setTimeout(()=>{},10000);`);
  const controller = new AbortController(), reason = new Error("fixture cancelled");
  const pending = herdrCliAsync(["api", "snapshot"], { signal: controller.signal });
  const check = assert.rejects(pending, (error) => error === reason);
  const deadline = Date.now() + 2_000;
  while (!existsSync(marker) && Date.now() < deadline) await delay(10);
  assert.equal(existsSync(marker), true, "test CLI actually started");
  const pid = Number(readFileSync(marker, "utf8"));
  controller.abort(reason); await check;
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(5);
  }
  assert.fail("cancelled CLI process survived");
});

test("startup confirmation uses async methods only and cancellation prevents another probe command", async (t) => {
  const herdr = new Herdr({ available: true });
  let runs = 0, entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  t.mock.method(herdr, "runInPane", () => { throw new Error("sync startup call"); });
  t.mock.method(herdr, "waitPaneOutput", () => { throw new Error("sync startup wait"); });
  t.mock.method(herdr, "runInPaneAsync", async () => { runs++; });
  t.mock.method(herdr, "waitPaneOutputAsync", async (_pane, _match, _timeout, signal) => {
    entered(); await delay(10_000, undefined, { signal }); return false;
  });
  const controller = new AbortController();
  const pending = herdr.runInPaneUntil("fixture-pane", "true", { signal: controller.signal });
  const check = assert.rejects(pending, /abort/i);
  await waiting; controller.abort(); await check;
  assert.equal(runs, 1);
});
