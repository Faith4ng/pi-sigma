/**
 * Does the pane backend really continue the same child session?
 * Step 1: a fresh explorer is told a number. Step 2: the same task is resumed
 * through manager.revive() (the path `subagent` + resume uses) and asked for it.
 *   node scripts/verify-pane-resume.ts
 *
 * Judging criteria (DESIGN-v2 §15 D17), all of them hard:
 *  - step 2 `status=completed` and its report contains the remembered number;
 *  - the transcript file is the *same* file (continued in place, not forked);
 *  - that file holds exactly **2** user messages: the original task and the one
 *    resume question. A third one means a prompt was re-sent, which is the
 *    failure mode D17's delivery discipline forbids (`DELIVERY_ROUNDS = 1`):
 *    an ambiguous probe must fail fast, never duplicate work.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StateStore } from "../runtime/modules/subagent/storage.ts";
import { TaskManager } from "../runtime/modules/subagent/task-manager.ts";
import { attemptStart, taskResultFacts } from "../runtime/modules/subagent/task-facts.ts";
import { Herdr } from "../runtime/sigma/herdr.ts";
import { closeRetainedChildTabsOnExit, paneBackendAvailable, runPaneChild } from "../runtime/modules/subagent/pane-runner.ts";
import { createProbeRoot, ProbeTabs, userMessagesOf } from "./probe-tabs.ts";

const gate = await paneBackendAvailable();
if (!gate.available) {
  console.error(`FAIL: no usable herdr environment (${gate.reason})`);
  process.exit(1);
}

const probeTabs = new ProbeTabs(new Herdr());
const root = createProbeRoot("sigma-resume-");
const workspace = join(root, "project");
const sessionDir = join(root, "sessions");
const parentSessionPath = join(root, "parent.jsonl");
mkdirSync(workspace, { mode: 0o700 });
mkdirSync(sessionDir, { mode: 0o700 });
writeFileSync(parentSessionPath, "{}\n", { mode: 0o600 });
const manager = new TaskManager({ parentSessionPath, parentCwd: workspace, sessionDir,
  store: new StateStore(root), runChild: runPaneChild });
const signal = new AbortController().signal;

async function verify(): Promise<void> {
  const first = manager.spawn({
    role: "explorer",
    workspaceRoot: workspace,
    task: "记住这个数字：7。只回复 MEMORIZED，不要使用任何工具。",
    timeoutSeconds: 180,
  }, { allowedReadRoots: [workspace], allowedWriteRoots: [] });
  const settled = await manager.awaitTerminal(first.task.taskId, signal);
  if (!settled || settled.task.status !== "completed") {
    throw new Error(`First turn did not complete: ${settled?.task.error ?? settled?.task.status ?? "no terminal result"}`);
  }
  const sessionOne = settled.task.childSessionPath;
  const firstId = settled.task.attempts.at(-1)?.sessionId;
  const baseline = userMessagesOf(sessionOne);
  console.log(`[step 1] user messages parsed=${baseline.parsed} raw=${baseline.raw} session=${sessionOne}`);
  manager.reconcile(first.task.taskId);

  // A resumed child inherits the original permission roots.
  const revived = await manager.revive({
    taskId: first.task.taskId,
    message: "我刚才让你记住的是哪个数字？只回复那个数字，不要使用任何工具。",
    timeoutSeconds: 180,
  }, signal);
  const task = revived.task;
  const last = task.attempts.at(-1);
  const users = userMessagesOf(task.childSessionPath);
  const sameFile = Boolean(sessionOne) && sessionOne === task.childSessionPath;
  const sameId = Boolean(firstId) && firstId === last?.sessionId;
  const facts = taskResultFacts(task);
  console.log(`[step 2] user messages parsed=${users.parsed} raw=${users.raw} sameFile=${sameFile} sameId=${sameId}`);
  console.log(`[lineage] status=${task.status} attempts=${facts.attemptNumber} revives=${facts.reviveCount} last=${facts.elapsedSeconds}s`);
  if (task.status !== "completed" || !/\b7\b/.test(revived.report)
    || !sameFile || !sameId || task.attempts.length !== 2 || facts.attemptNumber !== 2 || facts.reviveCount !== 1
    || !last?.startedAt || attemptStart(task) !== last.startedAt || facts.elapsedSeconds === undefined
    || baseline.parsed !== 1 || baseline.raw !== 1 || users.parsed !== 2 || users.raw !== 2) {
    throw new Error(`Inconsistent continuation: ${task.error ?? revived.report.slice(0, 180)}`);
  }
}

try {
  try {
    await verify();
  } finally {
    manager.disposeWatch();
    try { await probeTabs.cleanup(); }
    finally {
      await closeRetainedChildTabsOnExit();
      manager.releaseOwnership();
    }
  }
  rmSync(root, { recursive: true, force: true });
  console.log("PASS pane resume continues the same child session (one prompt per turn)");
} catch (error) {
  console.error(`FAIL: ${error}. Probe evidence retained at ${root}`);
  process.exitCode = 1;
}
