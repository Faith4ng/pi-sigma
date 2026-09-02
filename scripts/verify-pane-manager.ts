/**
 * Integration proof: TaskManager driving the pane backend (duplicate guard,
 * artifacts, Job Board and persistence all stay in the loop).
 *   node scripts/verify-pane-manager.ts
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { runnerFor, selectBackend } from "../runtime/backend.ts";
import { StateStore } from "../runtime/storage.ts";
import { Herdr, detectContext } from "../runtime/herdr.ts";
import { paneRunTarget } from "../runtime/pane-runner.ts";
import { TaskManager } from "../runtime/task-manager.ts";

process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());

const root = join("/tmp", `sigma-pane-mgr-${randomUUID().slice(0, 8)}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
const sessionDir = join(root, "sessions");
const parentSessionPath = join(root, "parent.jsonl");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(join(root, "state", "pi-sigma"), { recursive: true });
writeFileSync(parentSessionPath, "{}\n", "utf8");

const choice = selectBackend();
console.log(`[backend] ${choice.backend} — ${choice.reason}`);
if (choice.backend !== "pane") {
  console.error("this verification requires the pane backend");
  process.exit(1);
}

const manager = new TaskManager({
  parentSessionPath,
  parentCwd: workspace,
  sessionDir,
  store: new StateStore(root),
  runChild: runnerFor("pane"),
});
const signal = new AbortController().signal;

// ── D21 acceptance: the lamp must actually light ───────────────────────────
// "The tab exists" is not evidence of anything; the bug we fixed was exactly a
// tab that sat at `idle` while the child worked.
//
// ⚠ The sampler MUST be a separate process. The runner drives herdr through
// synchronous CLI calls, so it occupies the event loop for most of a run — an
// in-process poller here recorded zero samples while the lamp was plainly
// `working` (measured). It also cannot use the tab label, because teardown
// renames `σ …` to `✓ …`: instead it watches every σ/✓/↺ tab that appeared
// after we started, in this workspace only.
//
// ⚠ ORDER IS THE ASSERTION: this must run *before* manager.spawn(). The skip
// list is "tabs that already existed"; sampling after the spawn puts the child's
// own tab in it, so the poller silently skips the one tab that matters and the
// assertion passes on nothing (measured: raw dump full of the child tab, zero
// observations).
const samplerLog = join(root, "lamp.jsonl");
const knownTabIds = new Herdr(detectContext()).listTabs().map((tab) => tab.tab_id).join(",");
writeFileSync(samplerLog, "", "utf8");
const samplerErr = join(root, "lamp.err");
const samplerScript = join(import.meta.dirname, "lamp-sampler.ts");
// ⚠ Launch it through a *blocking* bash, not child_process.spawn(). `spawn()`
// hands the fork to libuv's thread pool, which needs the event loop to advance —
// and from here to `awaitTerminal` the runner occupies the loop with synchronous
// herdr CLI calls, so the sampler started only after we killed it (measured: an
// empty log with a lamp that was plainly working). nohup-from-bash forks inside
// this call, so it is alive before the run begins.
const samplerPid = Number(
  execFileSync(
    "bash",
    ["-c", 'nohup "$@" >/dev/null 2>"$LAMP_ERR" & echo $!', "sigma-lamp-sampler",
      process.execPath, samplerScript, detectContext().workspaceId ?? "", samplerLog, knownTabIds],
    { encoding: "utf8", env: { ...process.env, LAMP_ERR: samplerErr } },
  ).trim(),
);

const spawned = manager.spawn(
  {
    role: "explorer",
    task: "只回复一行：PANE-MGR-OK 后跟 1-10 的一个整数。不要使用任何工具。",
    timeoutSeconds: 180,
  },
  { allowedReadRoots: ["/tmp"], allowedWriteRoots: [] },
);
console.log(`[spawn] task=${spawned.task.taskId} duplicate=${spawned.duplicateSuppressed}`);

const first = await manager.awaitTerminal(spawned.task.taskId, signal);
if (!first) {
  try {
    process.kill(samplerPid);
  } catch {
    /* already gone */
  }
  console.error("FAIL: task did not settle");
  process.exit(1);
}
console.log(`[result] status=${first.task.status} report=${JSON.stringify(first.report.slice(0, 40))}`);
try {
  process.kill(samplerPid);
} catch {
  /* already gone */
}
const lamp = new Set<string>(
  readFileSync(samplerLog, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return String((JSON.parse(line) as any).agent_status);
      } catch {
        return "";
      }
    })
    .filter(Boolean),
);
if (lamp.size === 0) {
  // Never let an instrumentation failure masquerade as a dark lamp: that is how
  // the first two attempts at this assertion misled us.
  console.log(`[lamp] SAMPLER FAILURE — no observations at all (pid ${samplerPid}); stderr: ${readFileSync(samplerErr, "utf8").slice(0, 400) || "(empty)"}`);
}
console.log(`[paths] session=${first.task.childSessionPath ?? "none"}`);
console.log(`[lamp] statuses seen: ${[...lamp].join(", ") || "none"}`);

// ── D21 acceptance: pi's native parent link, written before pi ever booted ──
let header: any = {};
let linked = false;
let appended = false;
if (first.task.childSessionPath) {
  try {
    const lines = readFileSync(first.task.childSessionPath, "utf8").trim().split("\n");
    header = JSON.parse(lines[0] ?? "{}");
    linked = header?.parentSession === parentSessionPath;
    appended = lines.length > 1;
  } catch (error: any) {
    console.log(`[link] could not read the child header: ${error?.message ?? error}`);
  }
}
console.log(`[link] parentSession=${header?.parentSession ?? "MISSING"} expected=${parentSessionPath}`);
console.log(`[link] pi appended to our file (no rotation)=${appended}`);
if (!lamp.has("working")) console.log("FAIL: the child tab never reported working");
if (!linked) console.log("FAIL: the child transcript has no native parent link");

// Identical envelope *and* identical permission roots — anything else is a
// different objective and must not be suppressed.
const again = manager.spawn(
  { role: "explorer", task: "只回复一行：PANE-MGR-OK 后跟 1-10 的一个整数。不要使用任何工具。", timeoutSeconds: 180 },
  { allowedReadRoots: ["/tmp"], allowedWriteRoots: [] },
);
if (!again.duplicateSuppressed) {
  // Do not leave an accidental second child running.
  void manager.cancel(again.task.taskId, "verification cleanup");
}
console.log(`[duplicate guard] suppressed=${again.duplicateSuppressed} sameTask=${again.task.taskId === spawned.task.taskId}`);

const board = manager.board();
console.log(`[board] active=${board.active.length} unreconciled=${board.unreconciled.length} reusable=${board.unreconciled.filter((entry) => entry.reusable).length}`);
manager.reconcile(spawned.task.taskId);
console.log(`[after reconcile] unreconciled=${manager.board().unreconciled.length}`);

const ok =
  first.task.status === "completed" &&
  /PANE-MGR-OK/.test(first.report) &&
  again.duplicateSuppressed === true &&
  manager.board().unreconciled.length === 0 &&
  lamp.has("working") &&
  linked &&
  appended;
console.log(`\n${ok ? "PASS" : "FAIL"} pane backend through TaskManager`);

// Reclaim the σ tabs this run created (herdr agent names are released on exit,
// so the tab is the only handle left).
const herdr = new Herdr(detectContext());
for (const tab of herdr.listTabs().filter((entry) => entry.label?.startsWith("\u03c3"))) {
  herdr.adopt(tab.tab_id, tab.tab_id);
  try {
    herdr.closeTab(tab.tab_id);
  } catch {
    /* not ours */
  }
}

process.exit(ok ? 0 : 1);
