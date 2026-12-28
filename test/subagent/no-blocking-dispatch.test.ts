import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

/**
 * docs/MAINTENANCE.md §1.2 — the invariant this file exists to keep:
 *
 *   **No model-facing code path may wait for a child to settle.**
 *
 * Why it is a hard rule and not a preference: the parent's turn is the only
 * channel to the human. While a tool call is in flight the parent cannot emit a
 * single character, and the human's only remedy — ESC — aborted the tool signal,
 * which the old wait branch wired straight into `manager.cancel()`, killing the
 * child and discarding its work. So a blocking dispatch path did not merely
 * freeze the conversation; it made the one available exit destructive.
 *
 * Delivery is push-only (`pushTerminalResult`, a background `void` promise that
 * is never on a tool's return path) plus a non-blocking `harvest()` for the pull
 * side. The blocking `TaskManager.submit()` / `TaskManager.collect()` pair was
 * retired entirely (tests use the `submitAndWait()` helper in
 * `test/manager-submit.ts`), so two guards below pin the shape: a source
 * inventory of `runtime/modules/subagent/extension.ts`/`runtime/modules/subagent/task-manager.ts` proving the blocking
 * API cannot be rewired by accident, and a behavioural proof that `harvest()`
 * returns while a child is still running without touching it.
 */

const MAIN_TS = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");
const TASK_MANAGER_TS = readFileSync(new URL("../../runtime/modules/subagent/task-manager.ts", import.meta.url), "utf8");

/** Occurrences of `needle` in `haystack`. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("the subagent extension keeps exactly one awaitTerminal call site, inside pushTerminalResult", () => {
  const calls = count(MAIN_TS, "awaitTerminal(");
  assert.equal(
    calls,
    1,
    `runtime/modules/subagent/extension.ts must await a child's terminal state in exactly one place (the background push); found ${calls}`,
  );
  const callAt = MAIN_TS.indexOf("awaitTerminal(");
  const pushAt = MAIN_TS.indexOf("const pushTerminalResult =");
  assert.ok(pushAt >= 0, "pushTerminalResult disappeared from runtime/modules/subagent/extension.ts");
  assert.ok(
    callAt > pushAt,
    "the only awaitTerminal call must live inside pushTerminalResult (a detached `void …then()`, never a tool's return path)",
  );
  // It must still be detached: the push promise is fired, not returned.
  const pushBody = MAIN_TS.slice(pushAt, MAIN_TS.indexOf("const openPicker =", pushAt));
  assert.match(pushBody, /void runtime\.manager\s*\n?\s*\.awaitTerminal\(/, "pushTerminalResult must not await inline");
});

test("the subagent extension has no blocking pull path and no wait parameter left", () => {
  assert.equal(
    count(MAIN_TS, ".collect("),
    0,
    "TaskManager.collect() was retired; no tool may reach for a blocking pull (harvest() is the non-blocking read)",
  );
  assert.equal(
    count(MAIN_TS, ".submit("),
    0,
    "TaskManager.submit() was retired; the only dispatch path is the fire-and-forget spawn()",
  );
  assert.equal(
    count(TASK_MANAGER_TS, "async submit("),
    0,
    "TaskManager must not regain a production submit(): it had no production caller and kept a test-only wrapper alive",
  );
  assert.equal(
    count(TASK_MANAGER_TS, "async collect("),
    0,
    "TaskManager must not regain a production collect(): the blocking collect() had no production caller",
  );
  // `params.wait` / `params.waitFor` may only survive inside the detector's
  // JSDoc, which explains why reading them directly is a typecheck error.
  const offenders = MAIN_TS.split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.includes("params.wait"))
    .filter(({ line }) => !line.trimStart().startsWith("*"))
    .map(({ number, line }) => `  ${number}: ${line.trim()}`);
  assert.deepEqual(
    offenders,
    [],
    "removed parameters must be read only through removedFlag()/legacyWaitFor(), never as params.wait / params.waitFor:\n"
      + offenders.join("\n"),
  );
  assert.equal(count(MAIN_TS, "wait: Type.Optional"), 0, "subagent must not advertise a `wait` parameter");
  assert.equal(count(MAIN_TS, "waitFor: Type.Optional"), 0, "subagent_status must not advertise `waitFor`");
  assert.equal(count(MAIN_TS, "timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86_400"), 0,
    "subagent_status must not advertise a wait limit; harvest never waits");
  assert.ok(count(MAIN_TS, "collect: Type.Optional") === 1, "subagent_status must expose the non-blocking `collect` harvest");
  // The stale-name detectors are the sanctioned exception; keep them honest.
  assert.ok(MAIN_TS.includes("function removedFlag("), "removedFlag() detector is gone");
  assert.ok(MAIN_TS.includes("function legacyWaitFor("), "legacyWaitFor() detector is gone");
});

test("TaskManager exposes neither retired blocking dispatch nor blocking collect", () => {
  assert.equal("submit" in TaskManager.prototype, false);
  assert.equal("collect" in TaskManager.prototype, false);
});

test("TaskManager.harvest is not an async function at all", () => {
  const source = TaskManager.prototype.harvest.toString();
  assert.ok(!source.includes("await"), "harvest() must stay synchronous: an await here re-opens the frozen-parent-turn bug");
  assert.ok(!source.includes("awaitTerminal"), "harvest() must not reach for the waiter machinery");
});

/* ------------------------------------------------------------------ *
 * Behavioural half: harvest returns a snapshot and leaves the child alone.
 * ------------------------------------------------------------------ */

class MemoryStore {
  private readonly tasks = new Map<string, TaskRecord>();
  readonly dir: string;
  readonly legacyDir: string;

  constructor(root: string) {
    this.dir = join(root, "state");
    this.legacyDir = join(root, "legacy");
  }

  load(): PersistedState {
    return { version: 1, tasks: Object.fromEntries(this.list().map((task) => [task.taskId, task])) };
  }

  upsert(task: TaskRecord): void {
    const copy = structuredClone(task);
    delete copy.finalReport;
    delete copy.partialReport;
    this.tasks.set(task.taskId, copy);
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  list(): TaskRecord[] {
    return [...this.tasks.values()].map((task) => structuredClone(task));
  }
}

interface Harness {
  root: string;
  workspace: string;
  sessionDir: string;
  parentSessionPath: string;
  store: MemoryStore;
  manager: TaskManager;
  release: () => void;
}

function createHarness(): Harness {
  const root = tempDir("pi-sigma-no-blocking-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const store = new MemoryStore(root);
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const manager = new TaskManager({
    parentSessionPath: join(root, "parent.jsonl"),
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    runChild: async (options: ChildRunOptions): Promise<ChildRunResult> => {
      await gate;
      const sessionPath = join(options.sessionDir, `${options.sessionId}.jsonl`);
      writeFileSync(sessionPath, "{}\n", "utf8");
      const now = new Date().toISOString();
      return {
        sessionId: options.sessionId,
        sessionPath,
        report: "late report",
        stderr: "",
        exitCode: 0,
        cancelled: false,
        infraFailure: false,
        retryable: false,
        promptAccepted: true,
        startedAt: now,
        finishedAt: now,
      };
    },
  });
  return { root, workspace, sessionDir, parentSessionPath: join(root, "parent.jsonl"), store, manager, release };
}

function cleanup(harness: Harness): void {
  for (const task of harness.store.list()) {
    if (!task.scratchRoot) continue;
    try {
      removeTaskScratchRoot(task.scratchRoot);
    } catch {
      // Best effort.
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

test("harvest() returns immediately while a child runs, and does not cancel or reconcile it", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn({
      role: "explorer",
      task: "Inspect the workspace",
      workspaceRoot: harness.workspace,
      authorizedPaths: [],
    });
    const taskId = spawned.task.taskId;

    const startedAt = Date.now();
    const snapshot = harness.manager.harvest([taskId]);
    const elapsed = Date.now() - startedAt;

    // Not awaitable at all — the structural half of the guarantee.
    assert.equal(
      typeof (snapshot as unknown as { then?: unknown }).then,
      "undefined",
      "harvest() must return a plain snapshot, not a promise",
    );
    assert.ok(elapsed < 50, `harvest() took ${elapsed}ms with a child still running; it must not wait`);
    assert.deepEqual(snapshot.unfinished, [taskId]);
    assert.equal(snapshot.items.length, 0);

    const record = harness.manager.list().find((task) => task.taskId === taskId);
    assert.ok(record, "the task vanished from the board");
    assert.equal(record.status, "running", "harvest() must not cancel the child");
    // The regression that the old blocking path had: it suppressed the push for
    // every requested id up front, so a child still running when the wait timed
    // out had its report silently dropped forever.
    assert.notEqual(record.reconciled, true, "harvest() must not reconcile a task whose report it did not return");

    harness.release();
    const settled = await harness.manager.awaitTerminal(taskId, new AbortController().signal, 10);
    assert.ok(settled, "the child never settled; the fixture gate is broken");

    const after = harness.manager.harvest([taskId]);
    assert.deepEqual(after.unfinished, []);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].report, "late report");

    // Default scope is "everything still due": a report already handed over and
    // reconciled must not be served twice.
    const sweep = harness.manager.harvest();
    assert.equal(
      sweep.items.some((item) => item.taskId === taskId),
      false,
      "a reconciled report must not be harvested again by the default sweep",
    );
  } finally {
    harness.release();
    cleanup(harness);
  }
});
