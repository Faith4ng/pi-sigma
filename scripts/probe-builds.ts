import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Herdr, detectContext, herdrCliAsync, isHerdrNotFoundError } from "../runtime/sigma/herdr.ts";
import { launchBuild, openBuildView, requestBuildCancel, tmuxCommand } from "../runtime/modules/job/terminal.ts";
import { listBuilds, logPath, readBuildJson, readBuildStatus, readJob, type BuildOwner, type BuildResult, type BuildStatus, type BuildView } from "../runtime/modules/job/store.ts";

const SELF = fileURLToPath(import.meta.url);
const exec = promisify(execFile);
const gateScript = `
const fs = require('node:fs'), dir = process.argv[1];
const release = dir + '/release';
const watcher = fs.watch(dir, () => {
  if (!fs.existsSync(release)) return;
  watcher.close();
  console.log('fixture: finished after the parent exited');
  process.exitCode = 17;
});
fs.appendFileSync(dir + '/ready', String(process.pid) + '\\n');
console.log('fixture: started');
`;

// An isolated RPC Pi calls the registered tool directly from its startup hook.
// There is deliberately no prompt, provider call, or access to user's Pi state.
export default async function probeExtension(pi: ExtensionAPI) {
  const dir = process.env.PI_SIGMA_BUILD_PROBE_DIR;
  if (!dir?.startsWith("/tmp/psb-") || !process.env.PI_SIGMA_BUILD_PROBE_TMUX) return;
  type BuildCall = (id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<{
    isError?: boolean; content: unknown; details?: { status?: BuildStatus };
  }>;
  let call: BuildCall | undefined;
  const { default: registerSigma } = await import("../runtime/main.ts");
  registerSigma({ ...pi, registerTool(definition) {
    if (definition.name === "sigma_build") call = definition.execute as unknown as BuildCall;
    pi.registerTool(definition);
  } });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    try {
      assert(call, "sigma_build is registered");
      assert(pi.getCommands().some(({ name }) => name === "tasks"), "/tasks is registered");
      const reply = await call("fixture", {
        action: "start", cwd: dir, label: "fixture exit and reattach", timeoutSeconds: 25,
        argv: [process.execPath, "-e", gateScript, dir],
      }, undefined, undefined, ctx);
      assert(!reply.isError && reply.details?.status, JSON.stringify(reply.content));
      writeFileSync(join(dir, "receipt.json"), JSON.stringify({ id: reply.details.status.id }));
    } catch (error) {
      writeFileSync(join(dir, "receipt.json"), JSON.stringify({ error: String(error) }));
    } finally {
      ctx.shutdown();
    }
  });
}

async function waitFile(path: string, limitMs = 10_000): Promise<void> {
  if (existsSync(path)) return;
  const dir = resolve(path, "..");
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      watcher.close();
      if (error) reject(error); else resolve();
    };
    const watcher = watch(dir, () => { if (existsSync(path)) finish(); });
    const timer = setTimeout(() => finish(new Error(`Did not receive ${path}`)), limitMs);
    watcher.once("error", finish);
    if (existsSync(path)) finish();
  });
}

function viewAt(dir: string): BuildView {
  const view = readBuildJson<BuildView>(dir, "view.json");
  assert(view, "build tab has a creation receipt");
  return view;
}

async function closeProbeView(dir: string): Promise<void> {
  const view = viewAt(dir);
  const herdr = new Herdr();
  herdr.owned.link(view.paneId, view.tabId);
  await herdr.closeTabAsync(view.tabId);
}

async function assertUnfocused(dir: string): Promise<void> {
  const { tab } = await herdrCliAsync(["tab", "get", viewAt(dir).tabId], { timeoutMs: 4_000 });
  assert.equal(tab.focused, false, "the build tab did not take focus");
}

async function assertClosed(dir: string): Promise<void> {
  await waitFile(join(dir, "view-result.json"));
  const receipt = readBuildJson<{ state: string; note?: string }>(dir, "view-result.json");
  assert.equal(receipt?.state, "closed", JSON.stringify(receipt));
  await assert.rejects(herdrCliAsync(["tab", "get", viewAt(dir).tabId], { timeoutMs: 4_000 }), isHerdrNotFoundError);
}

async function resultAt(dir: string): Promise<BuildResult> {
  await waitFile(join(dir, "result.json"));
  const result = readBuildJson<BuildResult>(dir, "result.json");
  assert(result?.logSaved, `result and complete log: ${JSON.stringify(result)}`);
  return result;
}

// Opt in only in a dedicated workspace. Focus the test tab through the same
// route as /tasks, wait for finalization, then close the probe's own view.
async function checkFocusedView(root: string, owner: BuildOwner, dir: string, tmux: string) {
  const herdr = new Herdr();
  const parent = herdr.context.tabId;
  const before = await herdr.listTabsAsync();
  assert(parent && before.length === 1 && before[0].tab_id === parent && before[0].focused,
    "--check-focus requires a dedicated workspace with only the calling tab focused");
  const fixture = join(dir, "focus");
  mkdirSync(fixture, { mode: 0o700 });
  const started = await launchBuild(root, owner, {
    cwd: fixture, timeoutSeconds: 20, argv: [process.execPath, "-e", gateScript, fixture],
  }, tmux);
  await waitFile(join(fixture, "ready"));
  await assertUnfocused(started.dir);
  await openBuildView(root, started.job.id, owner);
  const view = viewAt(started.dir);
  assert(!view.openingUntil && !started.job.keepTab, "only actual focus may protect this view");
  const getTab = async () => (await herdrCliAsync(["tab", "get", view.tabId], { timeoutMs: 4_000 })).tab;
  assert.equal((await getTab()).focused, true);
  writeFileSync(join(fixture, "release"), "go");
  assert.equal((await resultAt(started.dir)).exitCode, 17);
  await waitFile(join(started.dir, "view-result.json"));
  assert.equal(readBuildJson<{ state: string }>(started.dir, "view-result.json")?.state, "kept");
  const tab = await getTab();
  assert.equal(tab.focused, true);
  assert.equal(tab.label, `${view.label} [finished]`);
  await closeProbeView(started.dir);
  assert((await herdr.listTabsAsync()).some(tab => tab.tab_id === parent && tab.focused));
  console.log("PASS: a focused tab survived completion without keepTab, then focus returned to the parent");
}

async function main() {
  assert(detectContext().available, "run this probe from inside Herdr");
  const tmux = process.argv[2] ?? "";
  assert(tmux, "usage: node scripts/probe-builds.ts /absolute/path/to/tmux [--check-focus]");
  const dir = mkdtempSync("/tmp/psb-");
  const xdg = join(dir, "state");
  const root = join(xdg, "pi-sigma", "builds");
  const agentDir = join(dir, "agent");
  const tmpRoot = join(dir, "sigma-tmp");
  const owner: BuildOwner = { sessionId: "plain-probe", sessionFile: join(dir, "plain-parent.jsonl") };
  mkdirSync(agentDir, { mode: 0o700 });
  mkdirSync(tmpRoot, { mode: 0o700 });
  writeFileSync(join(agentDir, "pi-sigma.json"), JSON.stringify({ version: 1, roleDefaultsVersion: 1, builds: { tmuxPath: tmux } }));
  try {
    const result = await exec("pi", ["--mode", "rpc", "--offline", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates",
      "--session-dir", join(dir, "sessions"), "-e", SELF], {
      cwd: dir, timeout: 15_000, maxBuffer: 128 * 1024,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SIGMA_TMP_ROOT: tmpRoot, XDG_STATE_HOME: xdg,
        PI_SIGMA_BUILD_PROBE_DIR: dir, PI_SIGMA_BUILD_PROBE_TMUX: tmux },
    });
    const receipt = readBuildJson<{ id?: string; error?: string }>(dir, "receipt.json");
    assert(receipt?.id, receipt?.error ?? `Isolated Pi exited without a submission: ${result.stderr.slice(0, 800)}`);
    const jobDir = join(root, receipt.id);
    const job = readJob(jobDir);
    assert(!readBuildJson(jobDir, "result.json"), "Pi exited while fixture command was unfinished");
    await waitFile(join(dir, "ready"));
    await assertUnfocused(jobDir);
    const oldView = viewAt(jobDir);
    await closeProbeView(jobDir);
    assert.equal(readBuildStatus(jobDir, job).state, "running");
    await openBuildView(root, job.id, job.owner, false);
    assert.notEqual(viewAt(jobDir).tabId, oldView.tabId);
    await assertUnfocused(jobDir);
    // Attach was only queued; wait for a completion-independent tmux screen marker.
    const attached = new Herdr();
    attached.owned.link(viewAt(jobDir).paneId, viewAt(jobDir).tabId);
    assert(await attached.waitPaneOutputAsync(viewAt(jobDir).paneId, "fixture: started", 4_000));
    assert.equal((await tmuxCommand(job, jobDir, "show-options", "-v", "-t", "=build:", "mouse")).trim(), "on",
      "the private tmux session keeps mouse scrolling enabled after reattach");
    writeFileSync(join(dir, "release"), "go");
    const failed = await resultAt(jobDir);
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.exitCode, 17);
    assert.equal(readFileSync(join(dir, "ready"), "utf8").trim().split("\n").length, 1, "reattach did not rerun the command");
    assert.match(readFileSync(logPath(jobDir), "utf8"), /fixture: started[\s\S]*finished after the parent exited/);
    assert.equal(listBuilds(root, job.owner)[0]?.state, "failed");
    assert.deepEqual(listBuilds(root, owner), [], "other Pi sessions do not inherit this build");
    await assertClosed(jobDir);
    console.log("PASS: actual isolated Pi exited; non-focused tab could be closed and reattached without rerun; exit 17 and log survived; tab auto-closed");

    const good = await launchBuild(root, owner, {
      cwd: dir, argv: ["node", "-e", "console.log('fixture: success')"], timeoutSeconds: 12,
    }, tmux);
    assert.equal((await resultAt(good.dir)).exitCode, 0);
    await assertClosed(good.dir);
    console.log("PASS: exit 0 recorded and own background tab auto-closed");

    const kept = await launchBuild(root, owner, {
      cwd: dir, argv: ["node", "-e", "console.log('fixture: keep this tab')"], timeoutSeconds: 12, keepTab: true,
    }, tmux);
    assert.equal((await resultAt(kept.dir)).exitCode, 0);
    await waitFile(join(kept.dir, "view-result.json"));
    assert.equal(readBuildJson<{ state: string }>(kept.dir, "view-result.json")?.state, "kept");
    const { tab } = await herdrCliAsync(["tab", "get", viewAt(kept.dir).tabId], { timeoutMs: 4_000 });
    assert.equal(tab.focused, false);
    assert.equal(tab.label, `${viewAt(kept.dir).label} [finished]`);
    await closeProbeView(kept.dir);
    console.log("PASS: explicit keep left the finished background tab for the user");

    if (process.argv.includes("--check-focus")) await checkFocusedView(root, owner, dir, tmux);

    const stubbornScript = `
process.on('SIGTERM', () => {});
const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync(process.argv[1], String(process.pid) + ' ' + String(child.pid));
setInterval(() => {}, 1000);
`;
    for (const cause of ["timed_out", "cancelled"] as const) {
      const entered = join(dir, cause);
      const started = await launchBuild(root, owner, {
        cwd: dir, label: `fixture ${cause}`, timeoutSeconds: cause === "timed_out" ? 3 : 12,
        argv: [process.execPath, "-e", stubbornScript, entered],
      }, tmux);
      await waitFile(entered);
      if (cause === "cancelled") assert(requestBuildCancel(root, started.job.id, owner));
      const stopped = await resultAt(started.dir);
      assert.equal(stopped.outcome, cause);
      const pids = readFileSync(entered, "utf8").split(" ").map(Number);
      assert.equal(pids.length, 2);
      for (const pid of pids) {
        assert(Number.isSafeInteger(pid) && pid > 1);
        const stat = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : "";
        assert(!stat || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z"), `Managed process ${pid} is still running`);
      }
      await assertClosed(started.dir);
      console.log(`PASS: ${cause} stopped the managed command and its child and recorded the outcome`);
    }
  } finally {
    if (existsSync(root)) {
      for (const id of readdirSync(root)) {
        const jobDir = join(root, id);
        const job = readJob(jobDir);
        // These sockets and tabs were created by this probe's private run root.
        if (existsSync(join(jobDir, "tmux.sock"))) await tmuxCommand(job, jobDir, "kill-server").catch(() => {});
        if (readBuildJson(jobDir, "view.json")) await closeProbeView(jobDir);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  await main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
