import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskManager } from "../runtime/task-manager.ts";
import type { PersistedState, TaskRecord } from "../runtime/types.ts";

process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());

const root = join("/tmp", `pi-sigma-e4e6-${crypto.randomUUID()}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
const sessionDir = join(root, "sessions");
const parentSessionPath = join(root, "parent.jsonl");
const stateDir = join(root, "state");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(parentSessionPath, "{}\n", "utf8");

class IntegrationStore {
  readonly dir = stateDir;
  readonly legacyDir = join(root, "legacy");
  private readonly tasks = new Map<string, TaskRecord>();

  load(): PersistedState {
    return { version: 1, tasks: {} };
  }

  list(parentSession?: string): TaskRecord[] {
    return [...this.tasks.values()].filter((task) => !parentSession || task.parentSessionPath === parentSession);
  }

  upsert(task: TaskRecord): void {
    this.tasks.set(task.taskId, structuredClone(task));
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  readReport(taskId: string): string | undefined {
    try {
      return readFileSync(join(this.dir, "reports", `${taskId}.md`), "utf8");
    } catch {
      return undefined;
    }
  }
}

const manager = new TaskManager({
  parentSessionPath,
  parentCwd: workspace,
  sessionDir,
  store: new IntegrationStore() as never,
});
const configuredModel = process.env.PI_SIGMA_TEST_MODEL
  ?? (process.env.PI_PROVIDER && process.env.PI_MODEL
    ? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
    : undefined);
const signal = new AbortController().signal;
let lastPhase = "";
const phases = (label: string) => (_task: TaskRecord, update: { phase: string }) => {
  if (update.phase !== lastPhase) {
    lastPhase = update.phase;
    console.log(`[${label}] ${update.phase}`);
  }
};
const commonOptions = {
  model: configuredModel,
  workspaceRoot: workspace,
  authorizedPaths: [],
  timeoutSeconds: 420,
  idleTimeoutSeconds: 180,
};

console.log(`[e4e6] model: ${configuredModel ?? "(inherit)"}`);
console.log("[e4e6] spawning two independent lanes (non-blocking)");
const laneA = manager.spawn({
  ...commonOptions,
  role: "explorer",
  task: "Read DESIGN.md and report its Phase 3 implementation notes for E4 (spawn/collect) and E6 (session reuse). Use a single read call. Produce the five-section report and conclude with the sentence: The E4/E6 design is verified by reading.",
  title: "E4E6 lane A",
}, { onUpdate: phases("A") });
const laneB = manager.spawn({
  ...commonOptions,
  role: "explorer",
  task: "Read README.md and summarize the project's verification commands. Use a single read call. Produce the five-section report and conclude with the sentence: The README commands are verified by reading.",
  title: "E4E6 lane B",
}, { onUpdate: phases("B") });

if (!laneA.duplicateSuppressed && !laneB.duplicateSuppressed && laneA.task.taskId !== laneB.task.taskId) {
  console.log(`[e4e6] spawn returned synchronously: ${laneA.task.taskId.slice(0, 8)} (${laneA.task.status}), ${laneB.task.taskId.slice(0, 8)} (${laneB.task.status})`);
} else {
  throw new Error("spawn did not create two distinct tasks");
}

console.log("[e4e6] parent does independent work while children run (no collect yet)");
const boardSnapshot1 = manager.board();
console.log(`[e4e6] board during work: active=${boardSnapshot1.active.map((t) => t.taskId.slice(0, 8)).join(",") || "none"}`);

console.log("[e4e6] collecting lane A only; lane B must keep running");
const collectedA = await manager.collect([laneA.task.taskId], signal, { timeoutSeconds: 300 });
if (collectedA.items.length !== 1 || collectedA.items[0].taskId !== laneA.task.taskId) {
  throw new Error("collect([A]) did not return exactly lane A");
}
if (collectedA.items[0].status !== "completed") {
  throw new Error(`lane A did not complete: ${collectedA.items[0].status}`);
}
const laneBStatus = manager.status(laneB.task.taskId).status;
const laneBUnharmed = !["cancelled", "failed", "orphaned"].includes(laneBStatus);
console.log(`[e4e6] lane A collected (${collectedA.items[0].report.length} chars); lane B status meanwhile: ${laneBStatus}`);

console.log("[e4e6] collecting lane B");
const collectedB = await manager.collect([laneB.task.taskId], signal, { timeoutSeconds: 300 });
if (collectedB.items.length !== 1 || collectedB.items[0].status !== "completed") {
  throw new Error("lane B did not complete");
}
console.log(`[e4e6] lane B collected (${collectedB.items[0].report.length} chars)`);

console.log("[e4e6] continuing lane A's completed session (E6 warm continuation)");
lastPhase = "";
const continued = await manager.revive({
  taskId: laneA.task.taskId,
  message: "Continue now in the same preserved session. Explicitly state in one sentence that this is the same preserved session continuing, referencing what lane A found before, then finish with a short five-section report.",
  timeoutSeconds: 420,
  idleTimeoutSeconds: 180,
}, signal, { onUpdate: phases("E6") });

// E2/E6 revive intentionally resets reconciliation (the task re-enters the active
// lifecycle); the subagent_revive tool reconciles after returning. Do the same.
const reconcileA = manager.reconcile(continued.task.taskId);

const summary = {
  laneAStatus: collectedA.items[0].status,
  laneBStatus,
  laneBUnharmedWhileACollected: laneBUnharmed,
  continuedStatus: continued.task.status,
  taskIdUnchanged: continued.task.taskId === laneA.task.taskId,
  sessionIdUnchanged: continued.task.childSessionId === laneA.task.childSessionId,
  sessionPathUnchanged: continued.task.childSessionPath === laneA.task.childSessionPath,
  attemptNumber: continued.task.attemptNumber,
  reviveCount: continued.task.reviveCount,
  resumed: continued.task.attempts.at(-1)?.resumed,
  continuationKind: continued.task.reviveHistory?.at(-1)?.kind,
  reportLength: continued.report.length,
  continuityMentioned: /same preserved session|continuation/i.test(continued.report),
  reconcileAApplied: reconcileA,
  reconciled: {
    A: manager.status(laneA.task.taskId).reconciled,
    B: manager.status(laneB.task.taskId).reconciled,
  },
  artifactsRoot: root,
};
console.log(JSON.stringify(summary, null, 2));
if (
  laneBUnharmed === false
  || continued.task.status !== "completed"
  || !summary.taskIdUnchanged
  || !summary.sessionIdUnchanged
  || !summary.sessionPathUnchanged
  || summary.attemptNumber !== 2
  || summary.reviveCount !== 1
  || summary.continuationKind !== "continuation"
  || !summary.resumed
  || !summary.continuityMentioned
  || !summary.reconcileAApplied
  || summary.reconciled.B !== true
) {
  console.error("===== CONTINUED REPORT (head) =====");
  console.error(continued.report.slice(0, 600));
  throw new Error("E4/E6 real RPC verification failed");
}