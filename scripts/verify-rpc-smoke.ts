/**
 * Minimal smoke for the rpc (headless) backend — TODO item 4 decision: the rpc
 * path is the **escape hatch** for environments without herdr (bare SSH, CI).
 * It gets no parity with the pane backend; this script only proves the minimal
 * chain still works:
 *
 *   backend selection forces rpc (PI_SIGMA_BACKEND=rpc)
 *     → TaskManager spawns a completion-type child through `runPiChild`
 *     → the child settles with task.status === "completed" and a non-empty report.
 *
 * ⚠ Calls the real provider and consumes model tokens — same warning as
 * `test:rpc:e1` / `test:rpc:e2` / `test:rpc:e4e6`.
 *
 *   node scripts/verify-rpc-smoke.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runnerFor, selectBackend } from "../runtime/backend.ts";
import { TaskManager } from "../runtime/task-manager.ts";
import type { PersistedState, TaskRecord } from "../runtime/types.ts";

// Escape hatch: force the headless runner through the documented env switch,
// then assert the selection mechanism actually resolved to rpc.
process.env.PI_SIGMA_BACKEND = "rpc";
process.env.PI_SIGMA_CLI_ENTRY ??= realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());

const choice = selectBackend();
if (choice.backend !== "rpc") {
  throw new Error(`expected the forced rpc backend, got ${choice.backend} (${choice.reason})`);
}
console.log(`[smoke] backend=${choice.backend} (${choice.reason})`);

const root = join("/tmp", `pi-sigma-rpc-smoke-${crypto.randomUUID()}`);
const workspace = realpathSync(join(import.meta.dirname, ".."));
const sessionDir = join(root, "sessions");
const parentSessionPath = join(root, "parent.jsonl");
const stateDir = join(root, "state");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(parentSessionPath, "{}\n", "utf8");

class SmokeStore {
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
}

const manager = new TaskManager({
  parentSessionPath,
  parentCwd: workspace,
  sessionDir,
  store: new SmokeStore() as never,
  // Deliberately wired from the selection mechanism, not hard-coded, so the
  // smoke also dies if backend selection ever stops honoring PI_SIGMA_BACKEND.
  runChild: runnerFor(choice.backend),
});
const configuredModel = process.env.PI_SIGMA_TEST_MODEL
  ?? (process.env.PI_PROVIDER && process.env.PI_MODEL
    ? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
    : undefined);

// Completion-type child (same shape as the probe COUNT_TASK briefs): a pure
// output task, no tools, bounded length, deterministic end.
const task = "本题只考输出，不要调用任何工具，不要读文件，不要提问。从 1 开始，每行只写一个整数，一直数到 20 才允许停；数到 20 后另起一行只写 SMOKE-RPC-DONE，不要再输出任何别的内容。";
let lastPhase = "";

const result = await manager.submit({
  role: "explorer",
  task,
  title: "Verify rpc smoke",
  model: configuredModel,
  workspaceRoot: workspace,
  authorizedPaths: [],
  timeoutSeconds: 300,
  idleTimeoutSeconds: 120,
}, new AbortController().signal, {
  onUpdate(_task, update) {
    if (update.phase !== lastPhase) {
      lastPhase = update.phase;
      console.log(`[smoke] ${update.phase}`);
    }
  },
});

const summary = {
  backend: choice.backend,
  status: result.task.status,
  reportLength: result.report.length,
  reportTail: result.report.trim().split("\n").slice(-2).join(" | ").slice(0, 200),
  failureKind: result.task.attempts.at(-1)?.failureKind,
  exitCode: result.task.attempts.at(-1)?.exitCode,
  childSessionPath: result.task.childSessionPath,
  artifactsRoot: root,
};
console.log(JSON.stringify(summary, null, 2));

if (result.task.status !== "completed") {
  console.error("===== FAILED SMOKE REPORT (head) =====");
  console.error(result.report.slice(0, 600) || "(empty report)");
  console.error(`error: ${result.task.error ?? "(none)"}`);
  throw new Error(`expected the rpc child to settle as completed, got ${result.task.status}`);
}
if (!result.report.trim()) {
  throw new Error("completed rpc task carried an empty report");
}
console.log("PASS rpc escape-hatch smoke (completed + non-empty report)");
