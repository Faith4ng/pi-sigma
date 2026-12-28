import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { TestContext } from "node:test";
import { tempDir, test } from "../temp-dir.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { StateStore } from "../../runtime/modules/subagent/storage.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { buildResultEnvelope, formatReportEnvelope, reportCardDetailsFromEnvelope, stripReportEnvelope } from "../../runtime/modules/subagent/report-card.ts";
import { parseSelfReport, UNKNOWN_SELF_REPORT, type ChildSelfReport } from "../../runtime/modules/subagent/self-report.ts";
import type { ChildRunOptions, ChildRunResult, TaskRequest } from "../../runtime/modules/subagent/types.ts";

isolateAgentDir();

type Runner = (options: ChildRunOptions) => Promise<ChildRunResult>;

function result(options: ChildRunOptions, overrides: Partial<ChildRunResult> = {}): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: options.sessionId,
    report: "42",
    stderr: "",
    exitCode: 0,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    startedAt: now,
    finishedAt: now,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(t: TestContext, runner: Runner) {
  const root = tempDir("sigma-task-self-report-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace);
  mkdirSync(sessionDir);
  const parentSessionPath = join(root, "parent.jsonl");
  const childSessionPath = join(sessionDir, "synthetic-child.jsonl");
  writeFileSync(childSessionPath, "{}\n");
  // Exercise real StateStore save/load without its global state-root constructor.
  // Every ledger and report artifact in this fixture stays under this temp root.
  const store = Object.create(StateStore.prototype) as StateStore;
  Object.defineProperties(store, {
    dir: { value: join(root, "state") },
    path: { value: join(root, "state", "tasks.json") },
    legacyDir: { value: join(root, "legacy") },
  });
  const managerOptions = {
    parentSessionPath, parentCwd: workspace, sessionDir, store,
    runChild: async (options: ChildRunOptions) => {
      options.onStarted?.(undefined, childSessionPath);
      return { ...await runner(options), sessionPath: childSessionPath };
    },
  };
  const manager = new TaskManager(managerOptions);
  t.after(() => {
    manager.disposeWatch();
    manager.releaseOwnership();
    for (const task of manager.list()) {
      if (task.scratchRoot) removeTaskScratchRoot(task.scratchRoot);
    }
  });
  const request: TaskRequest = { role: "explorer", task: "Return the requested raw body", workspaceRoot: workspace };
  return { manager, store, managerOptions, request };
}

async function spawnAndAwait(manager: TaskManager, request: TaskRequest) {
  const { task } = manager.spawn(request);
  const settled = await manager.awaitTerminal(task.taskId, new AbortController().signal);
  assert.ok(settled);
  // Let the manager release the completed runner before a test revives it.
  await nextTurn();
  return settled;
}

test("partial/blocked delivery and failed/passed verification do not change completed run status", async (t) => {
  const declarations: ChildSelfReport[] = [
    { delivery: "partial", verification: "passed" },
    { delivery: "blocked", verification: "failed" },
    { delivery: "completed", verification: "not_run" },
  ];
  for (const selfReport of declarations) {
    const h = harness(t, async (options) => result(options, { selfReport }));
    const settled = await spawnAndAwait(h.manager, h.request);
    assert.equal(settled.task.status, "completed");
    assert.equal(settled.task.attempts.at(-1)?.status, "completed");
    assert.deepEqual(settled.task.attempts.at(-1)?.selfReport, selfReport);
    assert.equal(settled.task.blockedSince, undefined, "delivery blocked is not the live blocked marker");
    assert.equal("selfReport" in settled.task, false, "the task must not duplicate the attempt fact");

    const status = h.manager.status(settled.task.taskId, true);
    const item = h.manager.harvest([settled.task.taskId]).items[0];
    assert.deepEqual(status.selfReport, selfReport);
    assert.deepEqual(item.selfReport, selfReport);
    // These are the three sources the subagent extension feeds to its shared envelope builder.
    const surfaces = [
      { status: settled.task.status, report: settled.report, selfReport: settled.task.attempts.at(-1)?.selfReport },
      status,
      item,
    ];
    for (const surface of surfaces) {
      const envelope = buildResultEnvelope({ kind: "result", status: surface.status, report: surface.report, selfReport: surface.selfReport, actions: [] });
      const text = formatReportEnvelope(envelope);
      assert.equal(envelope.status, "completed");
      assert.deepEqual(stripReportEnvelope(text).envelope?.selfReport, selfReport);
      assert.deepEqual(reportCardDetailsFromEnvelope(envelope).selfReport, selfReport);
      assert.match(text, /not independently verified/, "passed is a child claim, not proof or permission to run tests");
    }

    const loaded = h.store.load().tasks[settled.task.taskId];
    assert.deepEqual(loaded.attempts.at(-1)?.selfReport, selfReport);
    assert.equal("selfReport" in loaded, false);
    assert.equal(loaded.attempts.at(-1)?.report, undefined, "only metadata remains in the ledger");
    h.manager.releaseOwnership();
    const restored = new TaskManager(h.managerOptions);
    t.after(() => { restored.disposeWatch(); restored.releaseOwnership(); });
    assert.deepEqual(restored.status(settled.task.taskId).selfReport, selfReport);
    assert.deepEqual(restored.harvest([settled.task.taskId]).items[0].selfReport, selfReport);
  }
});

test("missing and malformed runner declarations never persist as claims or inferred not_run", async (t) => {
  for (const value of [undefined, null, [], { delivery: "completed" }, { delivery: "done", verification: "passed" }, { delivery: "completed", verification: "green" }]) {
    const h = harness(t, async (options) => result(options, { report: "Completed; all tests passed.", selfReport: value as never }));
    const settled = await spawnAndAwait(h.manager, h.request);
    const attempt = settled.task.attempts.at(-1)!;
    assert.equal(settled.task.status, "completed");
    assert.equal("selfReport" in attempt, false);
    assert.equal("selfReport" in h.store.load().tasks[settled.task.taskId].attempts.at(-1)!, false);
    assert.equal(h.manager.status(settled.task.taskId).selfReport, undefined);
    const item = h.manager.harvest([settled.task.taskId]).items[0];
    assert.equal(item.selfReport, undefined);
    const text = formatReportEnvelope(buildResultEnvelope({ kind: "result", ...item, report: item.report, actions: [] }));
    assert.match(text, /^delivery_self_report: unknown$/m);
    assert.match(text, /^verification_self_report: unknown$/m);
    assert.doesNotMatch(text, /not_run/);
  }
});

test("a valid declaration without a nonblank settled report is not persisted", async (t) => {
  for (const report of ["", " \r\n\t"]) {
    const h = harness(t, async (options) => result(options, { report, selfReport: { delivery: "completed", verification: "passed" } }));
    const settled = await spawnAndAwait(h.manager, h.request);
    assert.equal(settled.task.status, "failed", "the existing missing-report verdict is unchanged");
    assert.equal("selfReport" in settled.task.attempts.at(-1)!, false);
    assert.equal("selfReport" in h.store.load().tasks[settled.task.taskId].attempts.at(-1)!, false);
    assert.equal(h.manager.status(settled.task.taskId).selfReport, undefined);
    assert.equal(h.manager.harvest([settled.task.taskId]).items[0].selfReport, undefined);
  }
});

test("nonterminal projections hide the last settled claim during retry backoff and queued revive", async (t) => {
  const selfReport: ChildSelfReport = { delivery: "completed", verification: "failed" };
  const h = harness(t, async (options) => result(options, { selfReport }));
  const settled = await spawnAndAwait(h.manager, h.request);
  try {
    for (const status of ["queued", "starting", "running", "retrying"] as const) {
      // Model the gap before the manager has constructed a fresh attempt.
      settled.task.status = status;
      assert.deepEqual(settled.task.attempts.at(-1)?.selfReport, selfReport);
      assert.equal(h.manager.status(settled.task.taskId).selfReport, undefined);
    }
  } finally {
    settled.task.status = "completed";
  }
});

test("a revive that fails before creating an attempt cannot re-publish its source declaration", async (t) => {
  const selfReport: ChildSelfReport = { delivery: "completed", verification: "passed" };
  const h = harness(t, async (options) => result(options, { selfReport }));
  const settled = await spawnAndAwait(h.manager, h.request);
  const task = settled.task;
  // Model a profile/construction failure: revive lineage exists but no new attempt does.
  task.revivedFrom = { taskId: task.taskId, attemptId: task.attempts.at(-1)!.attemptId, reason: "completed" };
  task.status = "failed";
  task.finalReport = "manager failure before constructing an attempt";
  h.store.upsert(task);
  assert.equal(h.manager.status(task.taskId).selfReport, undefined);
  assert.equal(h.manager.harvest([task.taskId]).items[0].selfReport, undefined);
  h.manager.releaseOwnership();
  const restored = new TaskManager(h.managerOptions);
  t.after(() => { restored.disposeWatch(); restored.releaseOwnership(); });
  assert.equal(restored.status(task.taskId).selfReport, undefined);
  assert.equal(restored.harvest([task.taskId]).items[0].selfReport, undefined);
  assert.deepEqual(task.attempts.at(-1)?.selfReport, selfReport, "history is retained, not rewritten");
});

test("legacy and malformed saved metadata project as unknown without a ledger migration", async (t) => {
  const h = harness(t, async (options) => result(options));
  const settled = await spawnAndAwait(h.manager, h.request);
  for (const value of [undefined, { delivery: "completed", verification: "green" }]) {
    const state = h.store.load();
    const attempt = state.tasks[settled.task.taskId].attempts.at(-1)!;
    if (value !== undefined) attempt.selfReport = value as never;
    h.store.save(state);
    h.manager.releaseOwnership();
    const restored = new TaskManager(h.managerOptions);
    t.after(() => { restored.disposeWatch(); restored.releaseOwnership(); });
    assert.equal(restored.status(settled.task.taskId).selfReport, undefined);
    assert.equal(restored.harvest([settled.task.taskId]).items[0].selfReport, undefined);
    assert.deepEqual(parseSelfReport(h.store.load().tasks[settled.task.taskId].attempts.at(-1)?.selfReport) ?? UNKNOWN_SELF_REPORT, { delivery: "unknown", verification: "unknown" });
    restored.releaseOwnership();
  }
});

test("a retry uses only its fresh attempt declaration and retains prior claims only in history", async (t) => {
  const entered = deferred<void>();
  const release = deferred<void>();
  t.after(() => release.resolve());
  let calls = 0;
  const prior: ChildSelfReport = { delivery: "completed", verification: "failed" };
  const h = harness(t, async (options) => {
    calls += 1;
    if (calls === 1) return result(options, { selfReport: prior, infraFailure: true, retryable: true, failureKind: "process_error", error: "retryable fixture failure", exitCode: 1 });
    entered.resolve();
    await release.promise;
    return result(options);
  });
  const { task } = h.manager.spawn(h.request);
  await entered.promise;
  try {
    assert.equal(task.attempts.length, 2);
    assert.deepEqual(task.attempts[0].selfReport, prior);
    assert.equal(task.attempts[1].selfReport, undefined);
    assert.equal(h.manager.status(task.taskId).selfReport, undefined);
    assert.equal(h.store.load().tasks[task.taskId].attempts[1].selfReport, undefined);
  } finally {
    release.resolve();
  }
  const settled = await h.manager.awaitTerminal(task.taskId, new AbortController().signal);
  assert.equal(settled?.task.status, "completed");
  assert.equal(h.manager.harvest([task.taskId]).items[0].selfReport, undefined);
});

test("revive/continuation does not inherit completed delivery or failed verification", async (t) => {
  for (const initialFailure of [false, true]) {
    const entered = deferred<void>();
    const release = deferred<void>();
    t.after(() => release.resolve());
    const prior: ChildSelfReport = { delivery: "completed", verification: "failed" };
    let calls = 0;
    const h = harness(t, async (options) => {
      calls += 1;
      if (calls === 1) return result(options, { selfReport: prior, infraFailure: initialFailure, exitCode: initialFailure ? 1 : 0 });
      entered.resolve();
      await release.promise;
      return result(options);
    });
    const first = await spawnAndAwait(h.manager, h.request);
    const revived = h.manager.revive({ taskId: first.task.taskId, message: "Continue without making a declaration" }, new AbortController().signal);
    await entered.promise;
    try {
      const task = h.manager.get(first.task.taskId)!;
      assert.equal(task.attempts.length, 2);
      assert.deepEqual(task.attempts[0].selfReport, prior);
      assert.equal(task.attempts[1].selfReport, undefined);
      assert.equal(h.manager.status(task.taskId).selfReport, undefined);
    } finally {
      release.resolve();
    }
    const settled = await revived;
    assert.equal(settled.task.status, "completed");
    assert.equal(h.manager.harvest([settled.task.taskId]).items[0].selfReport, undefined);
    h.manager.releaseOwnership();
    const restored = new TaskManager(h.managerOptions);
    t.after(() => { restored.disposeWatch(); restored.releaseOwnership(); });
    assert.equal(restored.status(settled.task.taskId).selfReport, undefined);
    assert.deepEqual(h.store.load().tasks[settled.task.taskId].attempts[0].selfReport, prior);
  }
});

test("raw JSON, integers and whitespace-rich bodies survive manager result surfaces unchanged", async (t) => {
  for (const report of ["{\"answer\":42}", "42", " \r\n\t42  \r\n\r\n"]) {
    const h = harness(t, async (options) => result(options, { report, selfReport: { delivery: "partial", verification: "not_run" } }));
    const settled = await spawnAndAwait(h.manager, h.request);
    assert.equal(settled.report, report);
    assert.equal(h.manager.status(settled.task.taskId, true).report, report);
    assert.equal(h.manager.harvest([settled.task.taskId]).items[0].report, report);
    assert.equal(readFileSync(settled.task.reportPath!, "utf8"), report);
    assert.equal(readFileSync(settled.task.attempts.at(-1)!.reportPath!, "utf8"), report);
    h.manager.releaseOwnership();
    const restored = new TaskManager(h.managerOptions);
    t.after(() => { restored.disposeWatch(); restored.releaseOwnership(); });
    assert.equal(restored.status(settled.task.taskId, true).report, report, "restoring cannot trim or append bytes");
    assert.equal(restored.harvest([settled.task.taskId]).items[0].report, report);
  }
});

test("main threads self-report sources through all three result envelopes", () => {
  // The subagent extension imports the host SDK; inspect only the three wiring sites here.
  const source = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");
  assert.match(source, /selfReport: task\.attempts\.at\(-1\)\?\.attemptId !== task\.revivedFrom\?\.attemptId\s*\? task\.attempts\.at\(-1\)\?\.selfReport\s*: undefined/);
  assert.match(source, /selfReport: item\.selfReport/);
  assert.match(source, /selfReport: status\.selfReport/);
});
