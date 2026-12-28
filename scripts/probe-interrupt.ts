/**
 * Real-herdr acceptance for parent and human ESC interruption.
 * Run only by the parent: ~/Tools/scripts/idle-run 300 600 -- node scripts/probe-interrupt.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeTabViaCli, detectContext, Herdr } from "../runtime/sigma/herdr.ts";
import { COUNT_TASK } from "./probe-stalled.ts";
import { paneRunTarget, runPaneChild } from "../runtime/modules/subagent/pane-runner.ts";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { releaseTabClaim } from "../runtime/sigma/tab-claims.ts";
import { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import type { TaskRecord } from "../runtime/modules/subagent/types.ts";

const repo = resolve(import.meta.dirname, "..");
const runRoot = mkdtempSync(join(tmpdir(), "pi-sigma-interrupt-probe-"));
const sessionDir = join(runRoot, "sessions");
mkdirSync(sessionDir, { recursive: true });
const herdr = new Herdr(detectContext());
const interruptNotices: Array<{ taskId: string; at: string; source: string }> = [];
const owned: Array<{ task: TaskRecord; tabId: string }> = [];

async function until(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} was not observed within ${timeoutMs}ms`);
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Still a live run: a task that settled in the meantime has no channel to interrupt. */
function taskLive(task: TaskRecord): boolean {
  return task.status === "running" || task.status === "retrying";
}

function transcriptEntries(path: string | undefined): any[] {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function transcriptHasAssistantAborted(path: string | undefined): boolean {
  return transcriptEntries(path).some((entry) =>
    entry?.type === "message" && entry?.message?.role === "assistant" && entry?.message?.stopReason === "aborted"
  );
}

/** Match the same two structured interruption records as the production runner. */
function transcriptHasInterruptEvidence(path: string | undefined): boolean {
  return transcriptEntries(path).some((entry) => {
    if (entry?.type !== "message") return false;
    if (entry?.message?.role === "assistant") return entry.message.stopReason === "aborted";
    return entry?.message?.role === "toolResult"
      && entry?.message?.details?.aborted === true
      && entry?.message?.details?.status === "aborted";
  });
}

function assistantTexts(path: string | undefined): string[] {
  return transcriptEntries(path).flatMap((entry) => {
    if (entry?.type !== "message" || entry?.message?.role !== "assistant") return [];
    const value = (entry.message.content ?? []).filter((block: any) => block?.type === "text").map((block: any) => String(block.text ?? "")).join("\n").trim();
    return value ? [value] : [];
  });
}

const manager = new TaskManager({
  parentSessionPath: join(runRoot, "parent.jsonl"),
  parentCwd: repo,
  sessionDir,
  store: new StateStore(runRoot),
  runChild: runPaneChild,
  onChildInterrupted: (task, info) => {
    interruptNotices.push({ taskId: task.taskId, at: info.at, source: info.attributedTo });
    console.log(`interrupt push callback: ${task.role} ${task.taskId.slice(0, 8)} source=${info.attributedTo}`);
  },
});

function spawnQuiet(title: string, requirePreamble: boolean): TaskRecord {
  return manager.spawn({
    role: "fixer",
    title,
    task:
      `${requirePreamble ? "Before the tool call, write the exact sentence PRE-INTERRUPT-PARTIAL. Then " : ""}`
      + "run exactly `node scripts/fixtures/interrupt-sleeper.js` with the run tool. "
      + "It is intentionally silent for 90 seconds and prints only after sleeping. Wait for it, then report. "
      + "Do not substitute another command and do not report before the tool returns.",
    workspaceRoot: repo,
    timeoutSeconds: 240,
  }, { allowedReadRoots: [repo], allowedWriteRoots: [repo] }).task;
}

/**
 * Find the sleeper fixture's pid file inside a task's scratch root.
 *
 * Bounded on purpose: the scratch tree is small, and a probe that walks the whole
 * filesystem would be a bug in the probe.
 */
function findFixturePidFile(root: string | undefined, childPid: number | undefined): string {
  if (!root || !childPid) return "";
  const wanted = `${childPid}.pid`;
  const stack = [root];
  for (let visited = 0; stack.length && visited < 300; visited += 1) {
    const dir = stack.pop() as string;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name === "sessions") continue;
      const path = join(dir, name);
      let stats;
      try { stats = statSync(path); } catch { continue; }
      if (stats.isDirectory()) stack.push(path);
      else if (name === wanted) return path;
    }
  }
  return "";
}

async function readyQuietTask(task: TaskRecord): Promise<{ tabId: string; paneId: string; sleepPid: number }> {
  const target = paneRunTarget(task.role, task.taskId);
  let tabId = "";
  await until(() => {
    tabId = herdr.listTabs().find((tab) => tab.label === target.label)?.tab_id ?? "";
    return Boolean(tabId);
  }, 90_000, `own child tab ${target.label}`);
  owned.push({ task, tabId });
  // `run` hands the spawned command a *private* TMPDIR inside the task's own
  // scratch root (`runtime/modules/subagent/child/fixer-exec.ts`), so the fixture's pid file is
  // always under `task.scratchRoot` but the exact layout belongs to that helper.
  // The key is the child's pid, which the runner only learns after the pane is
  // up - so wait for it instead of building a path out of `undefined`.
  await until(() => pidAlive(task.pid), 90_000, `child pid for ${task.taskId.slice(0, 8)}`);
  let found = "";
  await until(() => {
    found = findFixturePidFile(task.scratchRoot, task.pid);
    return Boolean(found);
  }, 180_000, `quiet fixture pid file under ${task.scratchRoot ?? "unset scratch"} keyed on child pid ${task.pid ?? "unset"}`);
  const sleepPid = Number(readFileSync(found, "utf8").trim());
  assert.ok(Number.isInteger(sleepPid) && sleepPid > 1, `invalid fixture pid ${sleepPid}`);
  const agent = herdr.listAgents().find((candidate) => candidate.tab_id === tabId);
  assert.equal(agent?.agent_status, "working", "child must be working before ESC");
  assert.ok(agent.pane_id, "child agent has no pane id");
  return { tabId, paneId: agent.pane_id, sleepPid };
}

try {
  // ── assertion 9 (runs first): the question a human actually asks ───────────
  // "Stop it, then make it say where it got to." Counting is the shape whose
  // progress is visible on the child's own screen, so the probe can put two
  // numbers side by side: the last one it streamed before the abort, and the last
  // one it can still report afterwards. pi throws away the in-flight assistant
  // message when a turn is aborted (the aborted record's body is empty), so any
  // gap is a measured property of interrupting a live turn and gets printed, not
  // asserted away - the assertions here are about the supervision, not about how
  // much a model remembers of its own streaming.
  const counted = manager.spawn({
    role: "explorer",
    title: "interrupt mid-count probe",
    task: COUNT_TASK,
    timeoutSeconds: 240,
  }, { allowedReadRoots: ["/tmp"], allowedWriteRoots: [] }).task;
  let countedTab = "";
  await until(() => {
    countedTab = herdr.listTabs().find((tab) => tab.label === paneRunTarget(counted.role, counted.taskId).label)?.tab_id ?? "";
    return Boolean(countedTab);
  }, 90_000, `own child tab for ${counted.taskId.slice(0, 8)}`);
  owned.push({ task: counted, tabId: countedTab });
  const countedAgent = () => herdr.listAgents().find((candidate) => candidate.tab_id === countedTab);
  await until(() => countedAgent()?.agent_status === "working", 60_000, "counting child reached a working turn");
  // `readPane` is fenced to the runtime that created the pane - and that is the
  // runner's own Herdr instance, not this probe's. Adopt the pair through the
  // sanctioned reclaim entry point instead of bypassing the fence to read a
  // screen that this process is in fact watching over its own child.
  herdr.adopt(countedAgent()?.pane_id ?? "", countedTab);
  const screenNumbers = (): number[] => (
    // Only bare integer lines count: the pi footer carries digits (context sizes,
    // versions, timings) and a `\d+` over the whole screen would "find numbers"
    // before the child had written a single one.
    (herdr.readPane(countedAgent()?.pane_id ?? "", 40) ?? "").match(/^\s*\d{1,5}\s*$/gm) ?? []
  ).map((value) => Number(value.trim()));
  // The runner publishes the interrupt channel only once the child's follow-up
  // channel is ready (measured: +4.2s after spawn, and it moves with model speed),
  // so waiting for it is part of the fixture, not a workaround. Reaching into the
  // private map is the same deliberate choice this probe already makes for the
  // abort controller: "the interrupt was available" must be observed, not assumed.
  const channels = (manager as unknown as { interruptChannels: Map<string, unknown> }).interruptChannels;
  await until(() => channels.has(counted.taskId) && taskLive(counted), 60_000, "interrupt channel published");
  // Catching a live *count* needs the child to have started printing, and that is
  // the model's choice: measured 2026-09-13, the same fixture spent >25s in
  // thinking before its first number. This is the primary observable leg, so it
  // gets a generous bounded wait but is never silently converted into a skip.
  await until(() => screenNumbers().length > 0, 120_000, `counting lines rendered (status=${counted.status})`);
  const countedController = (manager as unknown as { active: Map<string, AbortController> }).active.get(counted.taskId);
  let countedAbortFired = false;
  countedController?.signal.addEventListener("abort", () => { countedAbortFired = true; }, { once: true });
  const streamedTo = Math.max(...screenNumbers());

  const countedOutcome = await manager.interrupt(counted.taskId);
  assert.equal(countedOutcome.took, true, JSON.stringify(countedOutcome));
  console.log(`assertion 9 outcome: before=${countedOutcome.before} after=${countedOutcome.after} via=${countedOutcome.via}`);
  // The generation leg specifically pins pi's assistant-aborted transcript
  // shape; the silent-tool legs below accept either production shape.
  await until(() => transcriptHasAssistantAborted(counted.childSessionPath), 15_000, "mid-count assistant-aborted transcript record");
  assert.equal(counted.status, "running", "an interrupted child must still own a live task");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const stillStreamingTo = Math.max(0, ...screenNumbers());
  assert.ok(stillStreamingTo <= streamedTo + 50, `counting kept running after the interrupt: ${streamedTo} -> ${stillStreamingTo}`);
  console.log(`assertion 9a ok: ESC stopped a live turn at ${streamedTo} (no runaway to ${stillStreamingTo}); task still running, aborted record present`);

  // Real progress, not a greeting: a one-word answer would satisfy
  // `lastSettledReport` and end the run with a stub report - the trap the tool
  // guidelines warn about, exercised here on purpose in the opposite direction.
  await manager.sendMessage(counted.taskId, "只用一行回答你刚才实际数到的最后一个整数，加上你被中断前正在做什么。不要继续数，不要寒暄。");
  const countedDone = await manager.awaitTerminal(counted.taskId, new AbortController().signal, 180);
  assert.ok(countedDone, "the interrupted counting child never settled");
  assert.equal(countedDone.task.status, "completed");
  const countedFailures = countedDone.task.attempts.map((attempt) => attempt.failureKind).filter(Boolean);
  assert.equal(countedFailures.includes("missing_report"), false, JSON.stringify(countedFailures));
  assert.equal(countedFailures.includes("wall_timeout"), false, JSON.stringify(countedFailures));
  assert.equal(countedAbortFired, false, "an interrupt must not fire the runner's abort signal");
  const claimed = Number((countedDone.report ?? "").match(/\b\d{1,5}\b/)?.[0] ?? -1);
  const countedVerdict = `passed (streamed to ${streamedTo}, reported ${claimed}, gap ${streamedTo - claimed})`;
  console.log(`assertion 9 ok: interrupted mid-count, redirected, settled with a report. ${countedVerdict} - gap = what aborting a turn costs, since pi does not persist the in-flight message`);

  // Assertions 1-6 and 8: TaskManager path with an acknowledged redirect.
  const task = spawnQuiet("parent interrupt real-herdr probe", false);
  const first = await readyQuietTask(task);
  console.log(`assertion 1 ok: agent_status=working pane=${first.paneId} pid=${first.sleepPid}`);
  const controller = (manager as unknown as { active: Map<string, AbortController> }).active.get(task.taskId);
  let abortFired = false;
  controller?.signal.addEventListener("abort", () => { abortFired = true; }, { once: true });

  const outcome = await manager.interrupt(task.taskId, "The sleep was intentionally interrupted. Do not rerun it. Give a truthful report and end with INTERRUPT-PROBE-COMPLETE.");
  assert.equal(outcome.took, true, JSON.stringify(outcome));
  assert.equal(outcome.redirect?.queued, true, JSON.stringify(outcome));
  assert.ok(outcome.redirect?.ackedAt, `redirect acknowledgement missing: ${JSON.stringify(outcome)}`);
  await until(() => transcriptHasInterruptEvidence(task.childSessionPath), 15_000, "structured interrupt transcript record");
  console.log(`assertion 2 outcome: before=${outcome.before} after=${outcome.after} via=${outcome.via}`);
  console.log(`assertion 2 ok: ${JSON.stringify(outcome)}`);
  await until(() => !pidAlive(first.sleepPid), 15_000, "interrupted sleep process death");
  console.log(`assertion 3 ok: fixture pid ${first.sleepPid} is dead`);
  assert.equal(task.status, "running");
  assert.equal(controller?.signal.aborted, false);
  assert.equal(abortFired, false);
  console.log("assertion 4 ok: task running; abort signal never fired");

  const completed = await manager.awaitTerminal(task.taskId, new AbortController().signal, 180);
  assert.ok(completed);
  assert.equal(completed.task.status, "completed");
  assert.match(completed.report, /INTERRUPT-PROBE-COMPLETE/);
  assert.equal(completed.task.attempts.at(-1)?.exitCode, 0);
  console.log("assertion 5 ok: redirect produced a final report and exit 0");
  const failures = completed.task.attempts.map((attempt) => attempt.failureKind).filter(Boolean);
  assert.equal(failures.includes("missing_report"), false);
  assert.equal(failures.includes("wall_timeout"), false);
  console.log("assertion 6 ok: no missing_report or wall_timeout");
  assert.equal(interruptNotices.filter((notice) => notice.taskId === task.taskId).length, 0);
  console.log("assertion 8 ok: acknowledged redirect suppressed the unattended-interrupt push");

  // Assertion 7: direct human-style Herdr.interrupt, never TaskManager.interrupt.
  const humanTask = spawnQuiet("human ESC real-herdr probe", true);
  const second = await readyQuietTask(humanTask);
  await until(() => assistantTexts(humanTask.childSessionPath).some((value) => value.includes("PRE-INTERRUPT-PARTIAL")), 15_000, "pre-interrupt assistant text");
  const preInterruptTexts = assistantTexts(humanTask.childSessionPath);
  herdr.interrupt(second.paneId);
  await until(() => transcriptHasInterruptEvidence(humanTask.childSessionPath), 15_000, "human-path structured interrupt record");
  await until(() => interruptNotices.some((notice) => notice.taskId === humanTask.taskId), 15_000, "human-path parent push callback");
  assert.equal(humanTask.status, "running");
  await manager.sendMessage(humanTask.taskId, "The human intentionally interrupted the sleep. Do not rerun it. Give the real current progress and end with HUMAN-INTERRUPT-COMPLETE.");
  const humanCompleted = await manager.awaitTerminal(humanTask.taskId, new AbortController().signal, 180);
  assert.ok(humanCompleted);
  assert.equal(humanCompleted.task.status, "completed");
  assert.match(humanCompleted.report, /HUMAN-INTERRUPT-COMPLETE/);
  assert.equal(preInterruptTexts.includes(humanCompleted.report.trim()), false, "pre-interrupt text was accepted as final report");
  const humanFailures = humanCompleted.task.attempts.map((attempt) => attempt.failureKind).filter(Boolean);
  assert.equal(humanFailures.includes("missing_report"), false);
  assert.equal(humanFailures.includes("wall_timeout"), false);
  assert.equal(interruptNotices.filter((notice) => notice.taskId === humanTask.taskId).length, 1, "human interruption pushed more than once");
  console.log("assertion 7 ok: direct ESC held terminalization, pushed once, and fenced pre-interrupt text");

  console.log(`\nprobe:interrupt 8 fixture/human legs + primary mid-count leg [${countedVerdict}]; evidence root=${runRoot}`);
} finally {
  // Close only exact tab ids with exact labels belonging to tasks spawned above.
  for (const { task, tabId } of owned) {
    const labels = ["σ", "✓", "!"].map((mark) => `${mark} ${task.role}·${task.taskId.slice(0, 4)}`);
    if (herdr.listTabs().some((tab) => tab.tab_id === tabId && labels.includes(String(tab.label ?? "")))) closeTabViaCli(tabId);
    releaseTabClaim(tabId);
  }
}
