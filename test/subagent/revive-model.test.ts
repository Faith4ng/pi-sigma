/**
 * P1 (retained-session model override): `resume` must be able to move a retained session off a dead
 * provider/model. Every attempt reads its model off the persisted task record,
 * so a task killed by an exhausted quota would otherwise be revived onto the
 * same dead model forever.
 *
 * The provider guard (`isChildUsableProvider`) lives in `runtime/modules/subagent/extension.ts` and the
 * tests do not import the subagent extension, so only the manager side of the fix is covered
 * here.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { TaskManager, looksLikeProviderQuotaError } from "../../runtime/modules/subagent/task-manager.ts";
import { submitAndWait } from "../manager-submit.ts";
import type {
  ChildRunOptions,
  ChildRunResult,
  ModelPlan,
  PersistedState,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

/**
 * A store that records the model value of every persist, so "the override was
 * written to the record" and "an identical override costs no extra write" are
 * observable instead of inferred.
 */
class TrackingStore {
  readonly dir: string;
  readonly legacyDir: string;
  readonly upserts: Array<{ taskId: string; model?: string }> = [];
  private readonly tasks = new Map<string, TaskRecord>();

  constructor(root: string) {
    this.dir = join(root, "state");
    this.legacyDir = join(root, "legacy");
  }

  load(): PersistedState {
    return { version: 1, tasks: Object.fromEntries(this.list().map((task) => [task.taskId, task])) };
  }

  upsert(task: TaskRecord): void {
    this.upserts.push({ taskId: task.taskId, model: task.model });
    const copy = structuredClone(task);
    delete copy.finalReport;
    delete copy.partialReport;
    copy.attempts = copy.attempts.map((attempt) => {
      const attemptCopy = { ...attempt };
      delete attemptCopy.report;
      return attemptCopy;
    });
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
}

interface HarnessOptions {
  /** Error text reported by every child attempt. */
  failureError?: string;
  /** Failure kind of every child attempt. */
  failureKind?: ChildRunResult["failureKind"];
  /**
   * When set, a *revived* attempt (`runOptions.resumeSessionPath` set) reports
   * this error text instead of `failureError`, so a revive can fail on a
   * different shape than the original attempt (used by the C5 test: an
   * ordinary first failure, then a provider-shaped revive failure).
   */
  reviveFailureError?: string;
  /** Failure kind of revived attempts when `reviveFailureError` is set. */
  reviveFailureKind?: ChildRunResult["failureKind"];
  /** When false (default) every attempt fails, keeping the task revive-able repeatedly. */
  succeedAfterFirst?: boolean;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const root = tempDir("pi-sigma-revive-model-");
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
  let calls = 0;
  const manager = new TaskManager({
    parentSessionPath,
    parentCwd: workspace,
    sessionDir,
    store: store as never,
    runChild: async (runOptions: ChildRunOptions): Promise<ChildRunResult> => {
      calls += 1;
      runnerModels.push(runOptions.model);
      runOptions.onStarted?.(4000 + calls, childSessionPath);
      const now = new Date().toISOString();
      const failed = options.succeedAfterFirst === true && calls > 1;
      const revived = runOptions.resumeSessionPath !== undefined;
      const errorText = revived && options.reviveFailureError !== undefined
        ? options.reviveFailureError
        : options.failureError ?? "child failed";
      const failureKind = revived && options.reviveFailureError !== undefined
        ? options.reviveFailureKind ?? "process_error"
        : options.failureKind ?? "process_error";
      return {
        sessionId: runOptions.sessionId,
        sessionPath: childSessionPath,
        report: failed ? "revived complete report" : "",
        stderr: failed ? "" : errorText,
        exitCode: failed ? 0 : 1,
        cancelled: false,
        infraFailure: !failed,
        retryable: false,
        ...(failed ? {} : { failureKind }),
        promptAccepted: true,
        ...(failed ? {} : { error: errorText }),
        startedAt: now,
        finishedAt: now,
      };
    },
  });
  return { root, workspace, parentSessionPath, sessionDir, childSessionPath, store, manager, runnerModels };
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

const DEAD_MODEL = "opencode-go/glm-5.3";
const WORKING_MODEL = "other-provider/other-model";

test("revive with a model override updates the task record, persists it, and the next attempt uses it", async () => {
  const harness = createHarness({
    failureError: "429 Monthly usage limit reached for this account",
    succeedAfterFirst: true,
  });
  try {
    const failed = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Revive model override", DEAD_MODEL),
      new AbortController().signal,
    );
    assert.equal(failed.task.status, "failed");
    assert.equal(failed.task.model, DEAD_MODEL);
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL]);

    const upsertsBeforeRevive = harness.store.upserts.length;
    const revived = await harness.manager.revive(
      {
        taskId: failed.task.taskId,
        message: "continue on a working model",
        model: `  ${WORKING_MODEL}  `,
      },
      new AbortController().signal,
    );

    // Whitespace is trimmed, and the override survives the revive.
    assert.equal(revived.task.model, WORKING_MODEL);
    assert.equal(revived.task.status, "completed");
    // The attempt that actually ran was handed the new model.
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, WORKING_MODEL]);
    // The record itself was rewritten: a reload of this task sees the new model.
    assert.equal(harness.store.persisted(failed.task.taskId)?.model, WORKING_MODEL);
    // The override is persisted at override time — the first persist of the
    // revive already carries it, before the attempt was queued.
    const firstReviveUpsert = harness.store.upserts.slice(upsertsBeforeRevive);
    assert.ok(firstReviveUpsert.length > 0, "the revive must persist");
    assert.equal(firstReviveUpsert[0]?.model, WORKING_MODEL);
    // An override is not a new task: identity, lineage and objective are intact.
    assert.equal(revived.task.attemptNumber, 2);
    assert.equal(revived.task.reviveCount, 1);
    assert.equal(revived.task.attempts[1].resumed, true);
  } finally {
    cleanup(harness);
  }
});

test("revive without a model keeps the model recorded on the task (regression guard)", async () => {
  const harness = createHarness({ failureError: "child exited with code 1", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Revive without model", DEAD_MODEL),
      new AbortController().signal,
    );
    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "continue" },
      new AbortController().signal,
    );
    assert.equal(revived.task.model, DEAD_MODEL);
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, DEAD_MODEL]);
    assert.equal(harness.store.persisted(failed.task.taskId)?.model, DEAD_MODEL);
  } finally {
    cleanup(harness);
  }
});

test("revive with a blank model is the same as passing nothing", async () => {
  const harness = createHarness({ failureError: "child exited with code 1", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Blank model override", DEAD_MODEL),
      new AbortController().signal,
    );
    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "continue", model: "   " },
      new AbortController().signal,
    );
    assert.equal(revived.task.model, DEAD_MODEL);
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, DEAD_MODEL]);
  } finally {
    cleanup(harness);
  }
});

test("revive with the model it already has changes nothing and costs no extra persist", async () => {
  const harness = createHarness({ failureError: "child exited with code 1" });
  try {
    const first = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Idempotent model override", DEAD_MODEL),
      new AbortController().signal,
    );

    const beforeSame = harness.store.upserts.length;
    const same = await harness.manager.revive(
      { taskId: first.task.taskId, message: "continue with the same model", model: DEAD_MODEL },
      new AbortController().signal,
    );
    const sameUpserts = harness.store.upserts.length - beforeSame;

    const beforeNone = harness.store.upserts.length;
    const plain = await harness.manager.revive(
      { taskId: first.task.taskId, message: "continue without a model" },
      new AbortController().signal,
    );
    const plainUpserts = harness.store.upserts.length - beforeNone;

    assert.equal(same.task.model, DEAD_MODEL);
    assert.equal(plain.task.model, DEAD_MODEL);
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, DEAD_MODEL, DEAD_MODEL]);
    // Identical override === the no-model path, write for write: an extra
    // persist here would mean a no-op rewrite on every resume.
    assert.equal(sameUpserts, plainUpserts);
  } finally {
    cleanup(harness);
  }
});

test("a later revive inherits the overridden model and the duplicate fingerprint ignores model", async () => {
  const harness = createHarness({ failureError: "429 Monthly usage limit reached for this account", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Override sticks", DEAD_MODEL),
      new AbortController().signal,
    );
    const objectiveHash = failed.task.objectiveHash;
    const duplicateKey = failed.task.duplicateKey;
    assert.ok(objectiveHash && duplicateKey);

    const first = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "round two", model: WORKING_MODEL },
      new AbortController().signal,
    );
    assert.equal(first.task.model, WORKING_MODEL);
    // Model is not part of the permission/objective fingerprint, so swapping it
    // neither trips the revive-time envelope check nor weakens the duplicate
    // dispatch guard.
    assert.equal(first.task.objectiveHash, objectiveHash);
    assert.equal(first.task.duplicateKey, duplicateKey);

    // Round three passes nothing: the override must still stand.
    const second = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "round three" },
      new AbortController().signal,
    );
    assert.equal(second.task.model, WORKING_MODEL);
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, WORKING_MODEL, WORKING_MODEL]);
  } finally {
    cleanup(harness);
  }
});

test("a quota-shaped failure gets the model-override hint in its terminal report", async () => {
  const quotaHarness = createHarness({
    failureError: "provider error: 429 Monthly usage limit",
    failureKind: "process_error",
  });
  const plainHarness = createHarness({ failureError: "child exited with code 1: TypeError: x is not a function" });
  try {
    const quota = await submitAndWait(quotaHarness.manager, 
      spawnRequest(quotaHarness, "Quota report hint", DEAD_MODEL),
      new AbortController().signal,
    );
    assert.equal(quota.task.status, "failed");
    assert.match(quota.report, /looks like a provider or quota rejection/);
    assert.match(quota.report, /pass `model` \(provider\/model or model id\) together with subagent \+ resume/);

    const plain = await submitAndWait(plainHarness.manager, 
      spawnRequest(plainHarness, "Ordinary report hint", DEAD_MODEL),
      new AbortController().signal,
    );
    assert.equal(plain.task.status, "failed");
    assert.doesNotMatch(plain.report, /provider or quota rejection/);
    // The ordinary resume hint is still there; nothing was reclassified.
    assert.match(plain.report, /use subagent with resume to continue the preserved child session/);
    assert.equal(plain.task.attempts.at(-1)?.failureKind, "process_error");
  } finally {
    cleanup(quotaHarness);
    cleanup(plainHarness);
  }
});

test("looksLikeProviderQuotaError hits provider/quota rejections without swallowing ordinary errors", () => {
  for (const text of [
    "429 Monthly usage limit reached",
    "provider rejected the request: You exceeded your current quota",
    "Rate limit exceeded, please retry later",
    "rate-limited by the upstream provider",
    "Too Many Requests",
    "insufficient credits for this provider",
    "HTTP 503: monthly limit on the account",
  ]) {
    assert.equal(looksLikeProviderQuotaError(text), true, `expected a provider-shaped error: ${text}`);
  }
  for (const text of [
    "child exited with code 1: TypeError: opts.map is not a function",
    "child exceeded wall clock",
    "no preserved child session to revive",
    "task reached the revive limit (3)",
    "permission envelope no longer matches its original fingerprint",
    "ENOENT: no such file or directory, open '/tmp/missing.jsonl'",
    "",
    undefined,
  ]) {
    assert.equal(looksLikeProviderQuotaError(text), false, `must not be read as a provider failure: ${text ?? "<undefined>"}`);
  }
});

// ─────────────────────────────────────── Step 1: modelPlan on the record ──────

/** A two-tier chain: the task starts on DEAD_MODEL and could fall back to WORKING_MODEL. */
const FALLBACK_PLAN: ModelPlan = {
  tiers: [
    { model: DEAD_MODEL, source: "profile", declared: DEAD_MODEL },
    { model: WORKING_MODEL, source: "fallback", declared: WORKING_MODEL },
  ],
  index: 0,
  declared: true,
};

test("a submitted modelPlan lands on the task record and each attempt records its model", async () => {
  const harness = createHarness({ failureError: "child failed" });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Submit with plan", DEAD_MODEL), modelPlan: FALLBACK_PLAN },
      new AbortController().signal,
    );
    assert.equal(failed.task.status, "failed");
    assert.deepEqual(failed.task.modelPlan, FALLBACK_PLAN);
    assert.equal(failed.task.attempts[0]?.model, failed.task.model);
    assert.equal(failed.task.attempts[0]?.model, DEAD_MODEL);
    // The plan survives a persist/reload round trip.
    assert.deepEqual(harness.store.persisted(failed.task.taskId)?.modelPlan, FALLBACK_PLAN);
    // The runner was handed the recorded model.
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL]);

    // A task submitted without a plan stays plan-less: undefined = "no chain".
    const plain = await submitAndWait(harness.manager, 
      spawnRequest(harness, "Submit without plan", DEAD_MODEL),
      new AbortController().signal,
    );
    assert.equal(plain.task.modelPlan, undefined);
  } finally {
    cleanup(harness);
  }
});

test("a revive model override re-anchors the plan: requested leads, remaining tiers follow (Q3)", async () => {
  const harness = createHarness({ failureError: "child failed", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Override re-anchors plan", DEAD_MODEL), modelPlan: FALLBACK_PLAN },
      new AbortController().signal,
    );
    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "continue on a working model", model: "other-provider/third-model" },
      new AbortController().signal,
    );
    assert.equal(revived.task.model, "other-provider/third-model");
    // The override becomes the new tier 1 and the not-yet-spent declared tiers
    // follow it, so the chain can still auto-advance after another provider
    // failure (Q3: an explicit model keeps the chain).
    assert.deepEqual(revived.task.modelPlan, {
      tiers: [
        { model: "other-provider/third-model", source: "requested", declared: "other-provider/third-model" },
        { model: WORKING_MODEL, source: "fallback", declared: WORKING_MODEL },
      ],
      index: 0,
      declared: true,
    });
  } finally {
    cleanup(harness);
  }
});

test("an override naming the next declared tier collapses the duplicate (Q3 dedup)", async () => {
  const harness = createHarness({ failureError: "child failed", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Override equals next tier", DEAD_MODEL), modelPlan: FALLBACK_PLAN },
      new AbortController().signal,
    );
    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "continue on the declared fallback", model: WORKING_MODEL },
      new AbortController().signal,
    );
    assert.equal(revived.task.model, WORKING_MODEL);
    assert.deepEqual(revived.task.modelPlan, {
      tiers: [{ model: WORKING_MODEL, source: "requested", declared: WORKING_MODEL }],
      index: 0,
      declared: false,
    });
  } finally {
    cleanup(harness);
  }
});

test("a revived attempt never auto-advances on a provider failure (C5)", async () => {
  const harness = createHarness({
    failureError: "child failed",
    failureKind: "process_error",
    reviveFailureError: "Error: fetch failed",
    reviveFailureKind: "missing_report",
  });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "Revive never auto-advances", DEAD_MODEL), modelPlan: FALLBACK_PLAN },
      new AbortController().signal,
    );
    assert.equal(failed.task.status, "failed");
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL], "the non-provider first failure must not advance");

    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "round two on the same dead provider" },
      new AbortController().signal,
    );
    assert.equal(revived.task.status, "failed");
    // A revive runs at most one attempt and never multiplies into a fallback
    // sibling, even when the revived failure reads provider-shaped.
    assert.deepEqual(harness.runnerModels, [DEAD_MODEL, DEAD_MODEL], "a revived attempt must never advance the chain");
    assert.equal(revived.task.model, DEAD_MODEL);
    assert.equal(revived.task.modelPlan?.index, 0);
    assert.equal(revived.task.modelAdvances, undefined);
    assert.equal(revived.task.attempts.length, 2);
    assert.equal(revived.task.attempts[1]?.resumed, true);
  } finally {
    cleanup(harness);
  }
});

test("a revive without a model override keeps the plan untouched", async () => {
  const harness = createHarness({ failureError: "child failed", succeedAfterFirst: true });
  try {
    const failed = await submitAndWait(harness.manager, 
      { ...spawnRequest(harness, "No-override revive keeps plan", DEAD_MODEL), modelPlan: FALLBACK_PLAN },
      new AbortController().signal,
    );
    const revived = await harness.manager.revive(
      { taskId: failed.task.taskId, message: "continue" },
      new AbortController().signal,
    );
    assert.deepEqual(revived.task.modelPlan, FALLBACK_PLAN);
    assert.equal(revived.task.attempts.at(-1)?.model, DEAD_MODEL);
  } finally {
    cleanup(harness);
  }
});
