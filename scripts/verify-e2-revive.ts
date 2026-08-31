import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskManager } from "../runtime/task-manager.ts";
import type { PersistedState, TaskRecord } from "../runtime/types.ts";

process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());

const root = join("/tmp", `pi-sigma-e2-${crypto.randomUUID()}`);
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
const firstController = new AbortController();
let cancellationScheduled = false;
let lastPhase = "";

const cancelled = await manager.submit({
  role: "explorer",
  task: "Inspect DESIGN.md and runtime/types.ts with separate reads, then produce the required five-section report.",
  title: "Verify E2 native revive",
  model: configuredModel,
  workspaceRoot: workspace,
  authorizedPaths: [],
  timeoutSeconds: 300,
  idleTimeoutSeconds: 120,
}, firstController.signal, {
  onUpdate(_task, update) {
    if (update.phase !== lastPhase) {
      lastPhase = update.phase;
      console.log(`[e2:first] ${update.phase}`);
    }
    if (!cancellationScheduled && update.phase.includes("tool running")) {
      cancellationScheduled = true;
      setTimeout(() => firstController.abort(), 1_000).unref();
    }
  },
});
if (cancelled.task.status !== "cancelled") throw new Error(`expected cancelled source task, got ${cancelled.task.status}`);
if (!cancelled.task.childSessionId || !cancelled.task.childSessionPath) {
  throw new Error("cancelled source did not preserve a resumable child session");
}
const sourceStatus = cancelled.task.status;
const sourceTaskId = cancelled.task.taskId;
const sourceSessionId = cancelled.task.childSessionId;
const sourceSessionPath = cancelled.task.childSessionPath;
lastPhase = "";

const revived = await manager.revive({
  taskId: cancelled.task.taskId,
  message: "Continue now. Complete the original inspection and explicitly state that this is the same preserved session with unchanged authorization roots.",
  timeoutSeconds: 300,
  idleTimeoutSeconds: 120,
}, new AbortController().signal, {
  onUpdate(_task, update) {
    if (update.phase !== lastPhase) {
      lastPhase = update.phase;
      console.log(`[e2:revive] ${update.phase}`);
    }
  },
});

const summary = {
  sourceStatus,
  revivedStatus: revived.task.status,
  taskIdUnchanged: revived.task.taskId === sourceTaskId,
  sessionIdUnchanged: revived.task.childSessionId === sourceSessionId,
  sessionPathUnchanged: revived.task.childSessionPath === sourceSessionPath,
  attemptNumber: revived.task.attemptNumber,
  reviveCount: revived.task.reviveCount,
  resumed: revived.task.attempts.at(-1)?.resumed,
  reportLength: revived.report.length,
  continuityMentioned: /same preserved session|unchanged authorization roots/i.test(revived.report),
  artifactsRoot: root,
};
console.log(JSON.stringify(summary, null, 2));
if (
  revived.task.status !== "completed"
  || !summary.taskIdUnchanged
  || !summary.sessionIdUnchanged
  || !summary.sessionPathUnchanged
  || summary.attemptNumber !== 2
  || summary.reviveCount !== 1
  || !summary.resumed
  || !summary.continuityMentioned
) {
  console.error("===== FAILED REVIVE REPORT (head) =====");
  console.error(revived.report.slice(0, 600));
  throw new Error("revived task did not preserve native session continuity and complete successfully");
}
