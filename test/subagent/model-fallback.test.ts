/**
 * Model fallback chain — Step 2 (invariants: `docs/MAINTENANCE.md` §1.2; design doc deleted):
 * the runtime advance inside the attempt loop, its nine trigger conditions,
 * the C2/C7/C9 witnesses and the C12 verbatim guards. Harness style follows
 * `test/subagent/revive-model.test.ts` (TrackingStore + per-attempt runner recording),
 * extended to also record the full `runChild` options of every attempt so the
 * permission envelope can be compared key for key (C9).
 *
 * The provider failure fixture is the real-machine capture from design
 * appendix A: `Error: fetch failed` ×4 plus `Error: Retry failed after 3
 * attempts: fetch failed`, as `pane-runner.ts` stores it.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import { submitAndWait } from "../manager-submit.ts";
import { MAX_ATTEMPTS } from "../../runtime/modules/subagent/types.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  ModelPlan,
  PersistedState,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

/**
 * A store that keeps a full copy of every persisted task, so the C7 test can
 * assert *what* was on the record at each runChild invocation instead of only
 * the final state.
 */
class TrackingStore {
  readonly dir: string;
  readonly legacyDir: string;
  readonly upserts: TaskRecord[] = [];
  private readonly tasks = new Map<string, TaskRecord>();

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
    copy.attempts = copy.attempts.map((attempt) => {
      const attemptCopy = { ...attempt };
      delete attemptCopy.report;
      return attemptCopy;
    });
    this.upserts.push(copy);
    this.tasks.set(task.taskId, copy);
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = [...this.tasks.values()].map((task) => structuredClone(task));
    return parentSessionPath ? tasks.filter((task) => task.parentSessionPath === parentSessionPath) : tasks;
  }

  /** What the record on disk would say after a reload. */
  persisted(taskId: string): TaskRecord | undefined {
    return this.list().find((task) => task.taskId === taskId);
  }
}

const TIER1 = "opencode-go/glm-5.3";
const TIER2 = "opencode-go/deepseek-v4-pro";
const TIER3 = "other-provider/other-model";

/** A fresh two-tier plan per call: the manager advances `plan.index` in place on the stored object. */
function twoTierPlan(): ModelPlan {
  return {
    tiers: [
      { model: TIER1, source: "profile", declared: TIER1 },
      { model: TIER2, source: "fallback", declared: TIER2 },
    ],
    index: 0,
    declared: true,
  };
}

/** A fresh three-tier plan per call (C2 witness). */
function threeTierPlan(): ModelPlan {
  return {
    tiers: [
      { model: TIER1, source: "profile", declared: TIER1 },
      { model: TIER2, source: "fallback", declared: TIER2 },
      { model: TIER3, source: "fallback", declared: TIER3 },
    ],
    index: 0,
    declared: true,
  };
}

/** The real-machine provider failure: no report, transport pattern, missing_report. */
function providerFailureResult(options: ChildRunOptions, sessionPath: string): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: options.sessionId,
    sessionPath,
    report: "",
    stderr: [
      " Error: fetch failed",
      " Error: fetch failed",
      " Error: fetch failed",
      " Error: fetch failed",
      " Error: Retry failed after 3 attempts: fetch failed",
    ].join("\n"),
    exitCode: 1,
    cancelled: false,
    infraFailure: true,
    retryable: false,
    failureKind: "missing_report",
    promptAccepted: true,
    error: "Error: fetch failed",
    startedAt: now,
    finishedAt: now,
  };
}

/** An ordinary child failure: no provider pattern anywhere. */
function ordinaryFailureResult(options: ChildRunOptions, sessionPath: string): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: options.sessionId,
    sessionPath,
    report: "",
    stderr: "child failed",
    exitCode: 1,
    cancelled: false,
    infraFailure: true,
    retryable: false,
    failureKind: "process_error",
    promptAccepted: true,
    error: "child exited with code 1",
    startedAt: now,
    finishedAt: now,
  };
}

/** A healthy child that returned a report. */
function completedResult(options: ChildRunOptions, sessionPath: string): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: options.sessionId,
    sessionPath,
    report: "complete report",
    stderr: "",
    exitCode: 0,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    promptAccepted: true,
    startedAt: now,
    finishedAt: now,
  };
}

interface Harness {
  root: string;
  workspace: string;
  parentSessionPath: string;
  sessionDir: string;
  childSessionPath: string;
  store: TrackingStore;
  manager: TaskManager;
  /** The model each attempt's runner was handed, in order. */
  runnerModels: Array<string | undefined>;
  /** The full ChildRunOptions of each attempt, for the C9 envelope comparison. */
  runnerOptions: ChildRunOptions[];
  /** `store.upserts` snapshot taken at each runChild invocation (C7 witness). */
  storeAtRun: TaskRecord[][];
}

interface HarnessOptions {
  /** Per-attempt result factory; defaults to the provider transport failure. */
  result?: (options: ChildRunOptions, call: number, sessionPath: string) => ChildRunResult;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const root = tempDir("pi-sigma-model-fallback-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  writeFileSync(parentSessionPath, "{}\n", "utf8");
  const childSessionPath = join(sessionDir, "preserved-child.jsonl");
  writeFileSync(childSessionPath, "{}\n", "utf8");
  const store = new TrackingStore(root);
  const runnerModels: Array<string | undefined> = [];
  const runnerOptions: ChildRunOptions[] = [];
  const storeAtRun: TaskRecord[][] = [];
  let calls = 0;
  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    runChild: async (runOptions: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      runnerModels.push(runOptions.model);
      runnerOptions.push(runOptions);
      // C7 witness: the persisted state exactly as this child was spawned on
      // top of it — the advance must already be on the record here.
      storeAtRun.push(structuredClone(store.upserts));
      runOptions.onStarted?.(4000 + calls, childSessionPath);
      return (options.result ?? (() => providerFailureResult(runOptions, childSessionPath)))(runOptions, calls, childSessionPath);
    },
  });
  return { root, workspace, parentSessionPath, sessionDir, childSessionPath, store, manager, runnerModels, runnerOptions, storeAtRun };
}

function spawnRequest(harness: Harness, task: string, model?: string) {
  return {
    role: "explorer" as const,
    task,
    workspaceRoot: harness.workspace,
    authorizedPaths: [],
    ...(model ? { model } : {}),
  };
}

function cleanup(harness: Harness): void {
  for (const task of harness.manager.list()) {
    if (!task.scratchRoot) continue;
    try {
      removeTaskScratchRoot(task.scratchRoot);
    } catch {
      /* best effort */
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

// ─────────────────────────────────────────────── the advance (positive) ──────

test("a provider failure with no report advances the chain: the next sibling runs tier 2", async () => {
  const harness = createHarness();
  const phases: string[] = [];
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Advance on provider failure", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
      { onUpdate: (_task, update) => phases.push(update.phase) },
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1, TIER2]);
    // Chain tail: tier 2 fails with the same provider pattern, there is no
    // tier 3, so the task terminalizes after exactly two attempts.
    assert.equal(done.task.attempts.length, 2);
    assert.equal(done.task.model, TIER2);
    assert.equal(done.task.modelPlan?.index, 1);
    assert.equal(done.task.modelAdvances?.length, 1);
    const advance = done.task.modelAdvances?.[0];
    assert.ok(advance, "the advance must be recorded");
    assert.equal(advance.class, "transport");
    assert.equal(advance.from, TIER1);
    assert.equal(advance.to, TIER2);
    assert.equal(advance.attemptId, done.task.attempts[0]?.attemptId);
    assert.equal(advance.reason, "transport failure: Error: fetch failed");
    assert.match(advance.at, /^\d{4}-\d{2}-\d{2}T/);
    // Per-attempt model accounting (design §9).
    assert.equal(done.task.attempts[0]?.model, TIER1);
    assert.equal(done.task.attempts[1]?.model, TIER2);
    // The advance phase names the class, the new model and the tier position.
    assert.ok(
      phases.some((phase) => phase.includes("transport") && phase.includes(TIER2) && phase.includes("tier 2/2")),
      `advance phase observed in: ${phases.join(" | ")}`,
    );
    // Terminal report: per-attempt model= and the Model chain section.
    assert.ok(done.report.includes(`; model=${TIER1}]: Error: fetch failed`), "attempt 1 line carries model=");
    assert.ok(done.report.includes(`; model=${TIER2}]: Error: fetch failed`), "attempt 2 line carries model=");
    assert.ok(done.report.includes("## Model chain"), done.report);
    assert.ok(done.report.includes(`- tier 1/2: ${TIER1} (source profile; declared ${TIER1})`));
    assert.ok(done.report.includes(`- tier 2/2: ${TIER2} (source fallback; declared ${TIER2})`));
    assert.ok(done.report.includes("- index: 1 (tier 2/2)"));
    assert.ok(done.report.includes(
      `- advance transport: tier 1/2 ${TIER1} → tier 2/2 ${TIER2} (attempt \`${advance.attemptId}\`): transport failure: Error: fetch failed`,
    ));
  } finally {
    cleanup(harness);
  }
});

test("a task can complete on the fallback tier without rolling back earlier workspace changes", async () => {
  const harness = createHarness({
    result: (options, call, sessionPath) => {
      const partialFile = join(options.workspaceRoot!, "partial-work.txt");
      if (call === 1) {
        // Simulate a tool write before the provider fails to return a report.
        writeFileSync(partialFile, "work already on disk", "utf8");
        return providerFailureResult(options, sessionPath);
      }
      assert.equal(readFileSync(partialFile, "utf8"), "work already on disk");
      assert.match(options.childPrompt ?? "", /Earlier attempts may already have changed the workspace/);
      assert.ok(!(options.childPrompt ?? "").includes("partial-work.txt"), "the handoff must not invent a changed-file inventory");
      return completedResult(options, sessionPath);
    },
  });
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Advance then complete", TIER1), role: "fixer", modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "completed");
    assert.deepEqual(harness.runnerModels, [TIER1, TIER2]);
    assert.equal(done.task.modelPlan?.index, 1);
    assert.equal(done.task.modelAdvances?.length, 1);
    assert.equal(done.report, "complete report");
  } finally {
    cleanup(harness);
  }
});

// ─────────────────────────────────────────────────────────────── C2 budget ───

test("a three-tier chain consumes at most MAX_ATTEMPTS children even when every tier fails (C2)", async () => {
  const harness = createHarness();
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "C2 budget bound", TIER1), modelPlan: threeTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1, TIER2, TIER3]);
    assert.equal(done.task.attempts.length, MAX_ATTEMPTS, "advancing never adds attempt budget");
    assert.equal(done.task.modelPlan?.index, 2);
    assert.equal(done.task.modelAdvances?.length, 2);
    assert.deepEqual(
      done.task.modelAdvances?.map((advance) => [advance.from, advance.to]),
      [[TIER1, TIER2], [TIER2, TIER3]],
    );
  } finally {
    cleanup(harness);
  }
});

// ───────────────────────────────────────────────────── C7: persist ordering ──

test("the advance is persisted before the second sibling is spawned (C7)", async () => {
  const harness = createHarness();
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "C7 persist order", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.equal(harness.storeAtRun.length, 2, "two runChild invocations");
    const beforeFirst = harness.storeAtRun[0] ?? [];
    const beforeSecond = harness.storeAtRun[1] ?? [];
    // Nothing tier-2-shaped was persisted before the first child was spawned.
    assert.ok(!beforeFirst.some((task) => task.model === TIER2), "no tier-2 state before the first spawn");
    assert.ok(!beforeFirst.some((task) => task.modelPlan?.index === 1));
    // Before the second child was spawned, a persisted record already carries
    // the new model, the bumped index and the advance record — in the same
    // write, so a crash between persist and spawn cannot double-advance. The
    // later snapshots (attempt-2 starting/running) carry the same fields; the
    // *first* tier-2 record is the advance write itself, still carrying the
    // advance phase.
    const advanced = beforeSecond.filter((task) =>
      task.model === TIER2 && task.modelPlan?.index === 1 && (task.modelAdvances?.length ?? 0) === 1);
    assert.ok(advanced.length >= 1, "the advance is persisted before the second spawn");
    assert.equal(advanced[0]?.currentPhase, `provider transport failure; advancing to model tier 2/2 (${TIER2})`);
    assert.equal(advanced[0]?.modelAdvances?.[0]?.to, TIER2);
    assert.equal(advanced[0]?.modelAdvances?.[0]?.class, "transport");
    // The plan survives a persist/reload round trip.
    assert.equal(harness.store.persisted(done.task.taskId)?.modelPlan?.index, 1);
  } finally {
    cleanup(harness);
  }
});

// ─────────────────────────── C9: the permission envelope never moves ─────────

test("an advance adds a retry handoff while preserving Task, permissions and profile (C9)", async () => {
  const harness = createHarness();
  try {
    await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "C9 envelope comparison", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(harness.runnerOptions.length, 2, "one option record per attempt");
    const first = harness.runnerOptions[0]!;
    const second = harness.runnerOptions[1]!;
    // The authority-defining keys are equal key for key: same role, same
    // prompt, same session dir, same task identity, same workspace and scratch
    // roots, same read/write envelope, same blocked roots,
    // same profile (tools + instructions), same wall clock, no provider
    // bridge, and no transcript resume on either attempt.
    const identical = [
      "role",
      "prompt",
      "cwd",
      "parentSessionPath",
      "sessionDir",
      "taskId",
      "workspaceRoot",
      "scratchRoot",
      "allowedReadRoots",
      "allowedWriteRoots",
      "blockedReadRoots",
      "profile",
      "timeoutSeconds",
      "resumeSessionPath",
    ] as const;
    for (const key of identical) {
      assert.deepEqual(second[key], first[key], `option key ${key} must be verbatim across tiers`);
    }
    // Only the retry handoff is added to the effective child prompt. It does
    // not expose model tiers, replay runner diagnostics, or replace the Task.
    const firstPrompt = first.childPrompt ?? "";
    const secondPrompt = second.childPrompt ?? "";
    assert.doesNotMatch(firstPrompt, /\[Pi Sigma retry handoff\]/);
    assert.ok(secondPrompt.includes(`Previous attempt: ${first.attemptId}; failure category: missing_report.`));
    assert.match(secondPrompt, /No previous attempt report is available/);
    assert.ok(!secondPrompt.includes("Error: fetch failed"));
    assert.ok(!secondPrompt.includes(TIER1));
    assert.ok(!secondPrompt.includes(TIER2));
    const marker = secondPrompt.indexOf("\n\n[Pi Sigma retry handoff]");
    const end = secondPrompt.indexOf("[End retry handoff]") + "[End retry handoff]".length;
    assert.ok(marker >= 0);
    assert.equal(secondPrompt.slice(0, marker) + secondPrompt.slice(end), firstPrompt);
    assert.ok(harness.storeAtRun[1]?.at(-1)?.systemSnapshot?.sources.includes("pi-sigma:retry-handoff"));
    // `sessionLaunchPath` is built by the pane runner from the session id, never
    // by the manager: it is absent on both records here (undefined on both
    // sides of the deepEqual above), and in the real runner it differs per
    // attempt by exactly the same rule as sessionId.
    assert.equal(first.sessionLaunchPath, undefined);
    assert.equal(second.sessionLaunchPath, undefined);
    // A fallback sibling must never resume a transcript (D16): the only
    // transcript-resuming path is revive.
    assert.equal(first.resumeSessionPath, undefined);
    assert.equal(second.resumeSessionPath, undefined);
    // `name` is `makeChildSessionName(role, title, sessionId)` and derives from
    // role + title for any short title (the session id only appears in the
    // truncation branch), so it is *stable* across tiers here — the per-run
    // herdr agent name is derived by the pane runner from the attempt id and
    // lives outside these manager-issued options.
    assert.equal(first.name, second.name);
    // Keys that differ by design:
    //  - `model`: the whole point of the advance;
    //  - `attemptId` / `sessionId`: a new sibling is a new attempt and a new
    //    session (D16: never a transcript resume), keeping one task identity
    //    across the chain.
    assert.notEqual(first.model, second.model);
    assert.equal(second.model, TIER2);
    assert.notEqual(first.attemptId, second.attemptId);
    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal(first.taskId, second.taskId, "one task identity across tiers");
  } finally {
    cleanup(harness);
  }
});

// ─────────────────────────────── the counterexample matrix (§7.1, C5/C10) ────

test("without any plan a provider failure keeps today's terminal state and report verbatim (C12)", async () => {
  const harness = createHarness();
  try {
    const done = await submitAndWait(harness.manager, 
      spawnRequest(harness, "no plan, provider text", TIER1),
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan, undefined);
    assert.equal(done.task.modelAdvances, undefined);
    assert.equal(done.task.currentPhase, "failed: missing_report");
    // The terminal report is the pre-fallback template, byte for byte: no
    // model= annotation, no Model chain section, no [model fallback] line.
    assert.doesNotMatch(done.report, /model=/);
    assert.doesNotMatch(done.report, /Model chain/);
    assert.doesNotMatch(done.report, /\[model fallback\]/);
    assert.match(
      done.report,
      /^- 1\. attempt `[0-9a-f-]+` \/ session `[0-9a-f-]+` \[missing_report; retryable=no\]: Error: fetch failed$/m,
    );
  } finally {
    cleanup(harness);
  }
});

test("a single-tier plan (no declared fallbacks) never advances and reports verbatim (C12)", async () => {
  const harness = createHarness();
  const plan: ModelPlan = {
    tiers: [{ model: TIER1, source: "profile", declared: TIER1 }],
    index: 0,
    declared: false,
  };
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "pin only, provider text", TIER1), modelPlan: plan },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
    assert.equal(done.task.currentPhase, "failed: missing_report");
    // Byte-for-byte the pre-fallback report: a declared=false plan behaves
    // exactly like no plan at all.
    assert.doesNotMatch(done.report, /model=/);
    assert.doesNotMatch(done.report, /Model chain/);
    assert.match(
      done.report,
      /^- 1\. attempt `[0-9a-f-]+` \/ session `[0-9a-f-]+` \[missing_report; retryable=no\]: Error: fetch failed$/m,
    );
  } finally {
    cleanup(harness);
  }
});

test("a non-empty report body never participates and never advances", async () => {
  const harness = createHarness({
    result: (options, _call, sessionPath) => ({
      ...providerFailureResult(options, sessionPath),
      report: "I ran out of quota mid-way: 429 quota exceeded; partial findings attached.",
    }),
  });
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "report body present", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
  } finally {
    cleanup(harness);
  }
});

test("a wall_timeout never advances even with provider text (design §8.2)", async () => {
  const harness = createHarness({
    result: (options, _call, sessionPath) => ({
      ...providerFailureResult(options, sessionPath),
      failureKind: "wall_timeout",
      error: "child exceeded wall clock: Error: fetch failed",
    }),
  });
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "wall timeout", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
    assert.equal(done.task.currentPhase, "failed: wall_timeout");
  } finally {
    cleanup(harness);
  }
});

test("a cancelled attempt never advances", async () => {
  const harness = createHarness({
    result: (options, _call, sessionPath) => ({
      ...providerFailureResult(options, sessionPath),
      cancelled: true,
    }),
  });
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "cancelled child", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "cancelled");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
  } finally {
    cleanup(harness);
  }
});

test("a revived attempt never auto-advances even when the provider pattern hits (C5)", async () => {
  const harness = createHarness({
    result: (options, _call, sessionPath) => options.resumeSessionPath !== undefined
      ? providerFailureResult(options, sessionPath)
      : ordinaryFailureResult(options, sessionPath),
  });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "revive never advances", TIER1), modelPlan: twoTierPlan() },
      new AbortController().signal,
    );
    assert.equal(failed.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1], "the non-provider first failure must not advance");

    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "round two on the same dead provider" },
      new AbortController().signal,
    );
    assert.equal(revived.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1, TIER1], "a revive must not spawn a fallback sibling");
    assert.equal(revived.task.model, TIER1);
    assert.equal(revived.task.modelPlan?.index, 0);
    assert.equal(revived.task.modelAdvances, undefined);
    assert.equal(revived.task.attempts.length, 2);
    assert.equal(revived.task.attempts[1]?.resumed, true);
  } finally {
    cleanup(harness);
  }
});

test("an explicit model without declared fallbacks never advances (Q3 / C10a)", async () => {
  const harness = createHarness();
  const plan: ModelPlan = {
    tiers: [{ model: TIER1, source: "requested", declared: TIER1 }],
    index: 0,
    declared: false,
  };
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "explicit model, no fallbacks", TIER1), modelPlan: plan },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1]);
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
    // Single-tier plan → today's report verbatim: no model=, no Model chain.
    assert.doesNotMatch(done.report, /model=/);
    assert.doesNotMatch(done.report, /Model chain/);
  } finally {
    cleanup(harness);
  }
});

test("an explicit model with declared fallbacks still advances (Q3 / C10b)", async () => {
  const harness = createHarness();
  const plan: ModelPlan = {
    tiers: [
      { model: TIER1, source: "requested", declared: TIER1 },
      { model: TIER2, source: "fallback", declared: TIER2 },
    ],
    index: 0,
    declared: true,
  };
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "explicit model, declared fallbacks", TIER1), modelPlan: plan },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1, TIER2]);
    assert.equal(done.task.modelPlan?.index, 1);
    assert.equal(done.task.modelAdvances?.length, 1);
    assert.equal(done.task.modelAdvances?.[0]?.class, "transport");
    assert.equal(done.task.attempts[0]?.model, TIER1);
    assert.equal(done.task.attempts[1]?.model, TIER2);
  } finally {
    cleanup(harness);
  }
});

test("a chain whose next tier repeats a tried model never advances (C3 defense in depth)", async () => {
  const harness = createHarness();
  const plan: ModelPlan = {
    tiers: [
      { model: TIER1, source: "profile", declared: TIER1 },
      { model: TIER1, source: "fallback", declared: TIER1 },
      { model: TIER2, source: "fallback", declared: TIER2 },
    ],
    index: 0,
    declared: true,
  };
  try {
    const done = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "duplicate next tier", TIER1), modelPlan: plan },
      new AbortController().signal,
    );
    assert.equal(done.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [TIER1], "the duplicate tier must not burn an attempt");
    assert.equal(done.task.attempts.length, 1);
    assert.equal(done.task.model, TIER1);
    assert.equal(done.task.modelPlan?.index, 0);
    assert.equal(done.task.modelAdvances, undefined);
  } finally {
    cleanup(harness);
  }
});
