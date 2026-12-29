/**
 * H5 lifecycle regressions: the waiting marker (`blockedSince` / `blockedKind`
 * / `blockedDetail`) is an observation by **one live attempt**, so it must not
 * survive that attempt. Left behind, a stale `blockedSince` reads as blocked the
 * instant a revived / new attempt goes live (`isBlocked` only checks
 * `isChildActive(status)`), re-reports a dialog nobody is looking at, and
 * carries the old episode identity into the notifier's per-episode budget.
 *
 * These are behaviour tests over the real `TaskManager` with an injected,
 * controllable runner — no herdr and no clock injection beyond the update
 * payloads the runner itself publishes. The counterpart for the notifier's own
 * ledgers lives in `test/subagent/blocked-policy.test.ts`; a single thin source pin at the
 * bottom only asserts the subagent extension wiring (one notifier per runtime), which no
 * unit test can reach.
 *
 * Contract held throughout: a wait is report-only. Nothing here cancels,
 * answers, approves or kills on account of a wait; every action below (cancel,
 * revive, retry) is an ordinary lifecycle transition that the marker must not
 * outlive.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, test } from "../temp-dir.ts";
import { removeTaskScratchRoot } from "../../runtime/sigma/path-policy.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";

isolateAgentDir();
import { TaskManager } from "../../runtime/modules/subagent/task-manager.ts";
import type {
  BlockedEpisodeRef,
  ChildRunOptions,
  ChildRunResult,
  PersistedState,
  SigmaRole,
  TaskRecord,
} from "../../runtime/modules/subagent/types.ts";

class MemoryStore {
  readonly dir: string;
  readonly legacyDir: string;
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
    this.tasks.set(task.taskId, copy);
  }

  remove(taskId: string): void {
    this.tasks.delete(taskId);
  }

  list(parentSessionPath?: string): TaskRecord[] {
    const tasks = [...this.tasks.values()].map((task) => structuredClone(task));
    return parentSessionPath ? tasks.filter((task) => task.parentSessionPath === parentSessionPath) : tasks;
  }
}

interface ChildControl {
  entered: (options: ChildRunOptions) => void;
  /** Stay running until the test releases the child. */
  hang: (report?: string) => Promise<ChildRunResult>;
}

interface Harness {
  root: string;
  workspace: string;
  sessionDir: string;
  parentSessionPath: string;
  store: MemoryStore;
  manager: TaskManager;
  /** Every authoritative active-wait set the manager published, in order. */
  published: BlockedEpisodeRef[][];
  /** The manager's most recent authoritative active-wait set. */
  active(): BlockedEpisodeRef[];
  entered: () => Promise<ChildRunOptions>;
  finishChild: (report?: string) => void;
}

function childResult(overrides: Partial<ChildRunResult> = {}): ChildRunResult {
  const now = new Date().toISOString();
  return {
    sessionId: "child-session",
    report: "",
    stderr: "",
    exitCode: 0,
    cancelled: false,
    infraFailure: false,
    retryable: false,
    promptAccepted: true,
    startedAt: now,
    finishedAt: now,
    ...overrides,
  };
}

function createHarness(
  options: {
    runChild?: (options: ChildRunOptions, control: ChildControl) => Promise<ChildRunResult>;
    /** Seed persisted records before the manager is constructed (reload/restore). */
    seed?: (store: MemoryStore, paths: { root: string; workspace: string; sessionDir: string; parentSessionPath: string }) => void;
  } = {},
): Harness {
  const root = tempDir("pi-sigma-blocked-lifecycle-");
  const workspace = join(root, "workspace");
  const sessionDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const parentSessionPath = join(root, "parent.jsonl");
  const store = new MemoryStore(root);
  options.seed?.(store, { root, workspace, sessionDir, parentSessionPath });
  const seen: ChildRunOptions[] = [];
  const waiters: Array<(options: ChildRunOptions) => void> = [];
  let release: ((report: string) => void) | undefined;

  const control: ChildControl = {
    entered: (childOptions) => {
      seen.push(childOptions);
      waiters.shift()?.(childOptions);
    },
    hang: (report = "complete report from the child") =>
      new Promise<ChildRunResult>((resolveResult) => {
        release = (text) => {
          const now = new Date().toISOString();
          resolveResult(childResult({ report: text, startedAt: now, finishedAt: now }));
        };
      }),
  };

  const runChild = options.runChild ?? (async (childOptions, innerControl) => {
    innerControl.entered(childOptions);
    return innerControl.hang();
  });

  const published: BlockedEpisodeRef[][] = [];
  const harness: Harness = {
    root,
    workspace,
    sessionDir,
    parentSessionPath,
    store,
    published,
    active: () => published.at(-1) ?? [],
    manager: new TaskManager({
      parentSessionPath,
      parentCwd: workspace,
      sessionDir,
      store: store as never,
      runChild: (childOptions) => runChild(childOptions, control),
      onBlockedEpisodesChanged: (episodes) => {
        // Snapshot: the manager hands a fresh array, but copy defensively so a
        // later mutation could never rewrite history.
        published.push(episodes.map((episode) => ({ ...episode })));
      },
    }),
    entered: async () => {
      const existing = seen.shift();
      if (existing) return existing;
      return new Promise<ChildRunOptions>((resolveOptions) => {
        waiters.push(resolveOptions);
      });
    },
    finishChild: (report) => release?.(report ?? "complete report from the child"),
  };
  return harness;
}

function request(harness: Harness, task = "hold a dialog open for a human", role: SigmaRole = "explorer") {
  return {
    role,
    task,
    workspaceRoot: harness.workspace,
    authorizedPaths: [],
  };
}

function cleanup(harness: Harness): void {
  for (const task of harness.store.list()) {
    if (!task.scratchRoot) continue;
    try {
      removeTaskScratchRoot(task.scratchRoot);
    } catch {
      // /tmp cleanup is best effort in tests.
    }
  }
  rmSync(harness.root, { recursive: true, force: true });
}

/** The waiting progress update `waitingProgress()` in pane-runner emits. */
function blockedUpdate(since: number, detail = "confirm approve the outside path?") {
  return {
    phase: "awaiting input",
    detail,
    transient: false,
    blocked: { kind: "sigma:permission", detail, since },
  };
}

/** Raise the wait on a live task through the same `onProgress` path production uses. */
function raiseWait(child: ChildRunOptions, since = Date.now(), detail?: string): number {
  child.onProgress?.(blockedUpdate(since, detail));
  return since;
}

async function settled(manager: TaskManager, controller: AbortController, taskId: string) {
  return manager.awaitTerminal(taskId, controller.signal);
}

test("an active wait stays on the board and is not cleared by supervision", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    const since = raiseWait(child, Date.now(), "which report should I keep?");

    // The three fields are all present, and the board projects them.
    assert.equal(task.blockedSince, since);
    assert.equal(task.blockedKind, "sigma:permission");
    assert.equal(task.blockedDetail, "which report should I keep?");
    const row = harness.manager.board().active.find((entry) => entry.taskId === task.taskId);
    assert.equal(row?.blocked, true);
    const status = harness.manager.status(task.taskId);
    assert.equal(status.blocked, true);
    assert.equal(status.blockedKind, row.blockedKind);
    assert.equal(status.blockedDetail, row.blockedDetail);
    assert.ok(typeof status.blockedForSeconds === "number");
    assert.equal(row?.blockedKind, "sigma:permission");
    assert.equal(row?.blockedDetail, "which report should I keep?");
    assert.equal(task.status, "running", "a wait is never a status");

    // Re-reporting the same episode and both supervision sweeps must not erase
    // the marker: the cleanup added for terminal/round boundaries must not reach
    // a wait that is still live.
    child.onProgress?.(blockedUpdate(since, "which report should I keep?"));
    harness.manager.refreshStalled();
    harness.manager.refreshBlocked();
    harness.manager.refreshBlocked();
    assert.equal(task.blockedSince, since, "a live wait survives supervision");

    // The label disappearing is the only thing that retires it early.
    child.onProgress?.({ phase: "waiting cleared", transient: true, blockedCleared: true });
    assert.equal(task.blockedSince, undefined);
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);
    assert.equal(harness.manager.board().active.find((entry) => entry.taskId === task.taskId)?.blocked, false);
    assert.equal(task.status, "running", "answering a dialog does not settle the child");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("cancelling a waiting task drops the marker (record and persisted store)", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "cancel a waiting child"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    raiseWait(child);

    const cancelled = await harness.manager.cancel(task.taskId, "human cancelled in /live");
    assert.equal(cancelled, true);
    assert.equal(task.status, "cancelled");
    assert.equal(task.blockedSince, undefined);
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);

    const persisted = harness.store.list().find((entry) => entry.taskId === task.taskId)!;
    assert.equal(persisted.blockedSince, undefined, "the residue must not survive in the persisted ledger");
    assert.equal(persisted.blockedKind, undefined);
    assert.equal(persisted.blockedDetail, undefined);
    assert.equal(persisted.status, "cancelled");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a completed child settles its wait with it", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "a wait that ends in a report"), {});
    const child = await harness.entered();
    const task = harness.manager.get(spawned.task.taskId)!;
    raiseWait(child);

    harness.finishChild("the human answered, here is the report");
    const done = await settled(harness.manager, new AbortController(), task.taskId);
    assert.equal(done?.task.status, "completed");
    assert.equal(task.blockedSince, undefined, "a wait must never outlive the attempt that observed it");
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);
    const persisted = harness.store.list().find((entry) => entry.taskId === task.taskId)!;
    assert.equal(persisted.blockedSince, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a failed child (terminal failure) settles its wait with it", async () => {
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      control.entered(childOptions);
      childOptions.onProgress?.(blockedUpdate(Date.now()));
      const now = new Date().toISOString();
      return childResult({
        report: "",
        stderr: "provider stopped",
        exitCode: 1,
        infraFailure: true,
        retryable: false,
        failureKind: "process_error",
        error: "provider stopped",
        startedAt: now,
        finishedAt: now,
      });
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "a wait that ends in failure"), {});
    await harness.entered();
    const settledResult = await settled(harness.manager, new AbortController(), spawned.task.taskId);
    const task = settledResult!.task;
    assert.equal(task.status, "failed");
    assert.equal(task.blockedSince, undefined);
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);
    const persisted = harness.store.list().find((entry) => entry.taskId === task.taskId)!;
    assert.equal(persisted.blockedSince, undefined);
  } finally {
    cleanup(harness);
  }
});

test("a stale wait cannot pollute the next execution: revive clears residue", async () => {
  let writtenSessionPath = "";
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      control.entered(childOptions);
      // The revive path requires the preserved transcript to exist on disk, so
      // write a minimal file at the path the runner reports (as pi would).
      writtenSessionPath = join(childOptions.sessionDir, `${childOptions.sessionId}.jsonl`);
      writeFileSync(writtenSessionPath, "{}\n", "utf8");
      childOptions.onStarted?.(process.pid, writtenSessionPath);
      const now = new Date().toISOString();
      return childResult({ report: "first report", sessionPath: writtenSessionPath, startedAt: now, finishedAt: now });
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "revive must not inherit a wait"), {});
    await harness.entered();
    const terminal = await settled(harness.manager, new AbortController(), spawned.task.taskId);
    const task = terminal!.task;
    assert.equal(task.status, "completed");

    // Residue that somehow reached the record (a persisted legacy record, or a
    // runner that died between raising the wait and retiring it): put the marker
    // back after the terminal write.
    task.blockedSince = Date.now() - 600_000;
    task.blockedKind = "sigma:permission";
    task.blockedDetail = "the old dialog";

    const revivePromise = harness.manager.revive(
      { taskId: task.taskId, message: "continue with the new brief" },
      new AbortController().signal,
    );
    // The revive body runs synchronously down to its first await, so the marker
    // must already be gone the moment it returns control to us.
    assert.equal(task.blockedSince, undefined, "revive clears the wait before the round can run");
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);
    assert.equal(
      harness.manager.board().active.find((entry) => entry.taskId === task.taskId)?.blocked,
      false,
      "a revived task must not read as blocked before its child has done anything",
    );

    const revived = await revivePromise;
    assert.equal(revived.task.status, "completed");
    assert.equal(revived.task.blockedSince, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a wait does not survive into an automatic sibling attempt", async () => {
  let calls = 0;
  let secondAttemptResidue: boolean | undefined;
  let retryBackoffResidue: boolean | undefined;
  let taskId = "";
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      calls += 1;
      if (calls === 1) {
        control.entered(childOptions);
        childOptions.onProgress?.(blockedUpdate(Date.now(), "first attempt's dialog"));
        const now = new Date().toISOString();
        // A retryable infrastructure failure drives the automatic-sibling path.
        return childResult({
          report: "",
          stderr: "transient",
          exitCode: 1,
          infraFailure: true,
          retryable: true,
          failureKind: "process_error",
          startedAt: now,
          finishedAt: now,
        });
      }
      // Read BEFORE signalling entry so the test sees the value the moment
      // `entered()` resolves for attempt two.
      secondAttemptResidue = harness.manager.get(taskId)!.blockedSince !== undefined;
      control.entered(childOptions);
      return control.hang("sibling report");
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "retry must not inherit a wait"), {
      onUpdate: (task, update) => {
        // The retry-backoff window is still `isChildActive("retrying")`, so a
        // stale marker would keep reading as blocked between the two attempts.
        if (update.phase.startsWith("retryable ")) {
          retryBackoffResidue = task.blockedSince !== undefined;
        }
      },
    });
    taskId = spawned.task.taskId;
    await harness.entered(); // attempt one
    await harness.entered(); // attempt two (after the retry delay)
    assert.equal(calls, 2);
    assert.equal(retryBackoffResidue, false, "the wait must be gone during the retry backoff, not only at the next attempt");
    assert.equal(secondAttemptResidue, false, "a new attempt must not be born reading as blocked");
    const task = harness.manager.get(taskId)!;
    assert.equal(task.status, "running");
    assert.equal(task.blockedSince, undefined);
    assert.equal(task.blockedKind, undefined);
    assert.equal(task.blockedDetail, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("the Job Board view of a settled wait is not blocked", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "board must not remember the wait"), {});
    const child = await harness.entered();
    raiseWait(child);
    assert.equal(harness.manager.board().active[0]?.blocked, true);
    harness.finishChild("done");
    await settled(harness.manager, new AbortController(), spawned.task.taskId);
    const board = harness.manager.board();
    assert.equal(board.active.some((entry) => entry.blocked), false);
    const record = harness.manager.get(spawned.task.taskId)!;
    assert.equal(record.blockedSince, undefined);
    assert.equal(record.blockedKind, undefined);
    assert.equal(record.blockedDetail, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

// ─────────────────────────── authoritative active-wait publication ──────────
//
// The notifier's per-episode budget lives only as long as the manager says the
// wait is up. These tests assert the manager's side of that contract — the
// `onBlockedEpisodesChanged` set — across every lifecycle edge that ends a wait,
// and that a sibling's *live* wait is never dropped by another task's transition.

interface LiveWait {
  taskId: string;
  since: number;
  child: ChildRunOptions;
}

/** A live, blocked task whose child is hanging. */
async function liveWait(harness: Harness, title = "hold a dialog open"): Promise<LiveWait> {
  const spawned = harness.manager.spawn(request(harness, title), {});
  const child = await harness.entered();
  const since = raiseWait(child, Date.now(), "which report should I keep?");
  return { taskId: spawned.task.taskId, since, child };
}

test("raising a wait publishes exactly its (taskId, blockedSince) as active", async () => {
  const harness = createHarness();
  try {
    const { taskId, since } = await liveWait(harness);
    assert.deepEqual(harness.active(), [{ taskId, blockedSince: since }]);
    // A second, unrelated task raising its *own* wait must not drop the first.
    const sibling = await liveWait(harness, "a different dialog");
    assert.deepEqual(
      [...harness.active()].sort((a, b) => a.taskId.localeCompare(b.taskId)),
      [{ taskId, blockedSince: since }, { taskId: sibling.taskId, blockedSince: sibling.since }]
        .sort((a, b) => a.taskId.localeCompare(b.taskId)),
      "two live waits are both active",
    );
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("clearing the label retires only that episode from the active set", async () => {
  const harness = createHarness();
  try {
    const first = await liveWait(harness, "first dialog");
    const second = await liveWait(harness, "second dialog");
    assert.equal(harness.active().length, 2);

    // The runner's `blockedCleared` update is the label-retirement edge.
    first.child.onProgress?.({ phase: "waiting cleared", transient: true, blockedCleared: true });
    assert.deepEqual(harness.active(), [{ taskId: second.taskId, blockedSince: second.since }], "the cleared episode is gone; the live one stays");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("cancel/completion/failure/removal each retire the episode from the active set", async () => {
  // Cancellation.
  {
    const harness = createHarness();
    try {
      const { taskId } = await liveWait(harness);
      assert.equal(harness.active().length, 1);
      await harness.manager.cancel(taskId, "human cancelled in /live");
      assert.deepEqual(harness.active(), [], "a cancelled wait is released");
    } finally {
      harness.finishChild();
      cleanup(harness);
    }
  }
  // Completion.
  {
    const harness = createHarness();
    try {
      const { taskId } = await liveWait(harness);
      harness.finishChild("done");
      await settled(harness.manager, new AbortController(), taskId);
      assert.deepEqual(harness.active(), [], "a completed wait is released");
    } finally {
      harness.finishChild();
      cleanup(harness);
    }
  }
  // Failure.
  {
    const harness = createHarness({
      runChild: async (childOptions, control) => {
        control.entered(childOptions);
        childOptions.onProgress?.(blockedUpdate(Date.now()));
        const now = new Date().toISOString();
        return childResult({
          report: "",
          stderr: "provider stopped",
          exitCode: 1,
          infraFailure: true,
          retryable: false,
          failureKind: "process_error",
          error: "provider stopped",
          startedAt: now,
          finishedAt: now,
        });
      },
    });
    try {
      const spawned = harness.manager.spawn(request(harness, "a wait that ends in failure"), {});
      await harness.entered();
      await settled(harness.manager, new AbortController(), spawned.task.taskId);
      assert.deepEqual(harness.active(), [], "a failed wait is released");
    } finally {
      cleanup(harness);
    }
  }
});

test("a retry backoff retires the failed attempt's episode before the sibling starts", async () => {
  let calls = 0;
  let activeDuringBackoff: number | undefined;
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      calls += 1;
      if (calls === 1) {
        control.entered(childOptions);
        childOptions.onProgress?.(blockedUpdate(Date.now(), "first attempt's dialog"));
        const now = new Date().toISOString();
        return childResult({
          report: "",
          stderr: "transient",
          exitCode: 1,
          infraFailure: true,
          retryable: true,
          failureKind: "process_error",
          startedAt: now,
          finishedAt: now,
        });
      }
      control.entered(childOptions);
      return control.hang("sibling report");
    },
  });
  try {
    harness.manager.spawn(request(harness, "retry must not inherit a wait"), {
      onUpdate: (task, update) => {
        // The retry-backoff window is still `isChildActive("retrying")`, so a
        // stale marker would keep the episode reading as active between attempts.
        if (update.phase.startsWith("retryable ")) activeDuringBackoff = harness.active().length;
      },
    });
    await harness.entered(); // attempt one
    await harness.entered(); // attempt two (after the retry delay)
    assert.equal(calls, 2);
    assert.equal(activeDuringBackoff, 0, "the failed attempt's wait is not active during the backoff");
    assert.deepEqual(harness.active(), [], "and no stale active set survives into the sibling");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("one task ending its wait does not retire a sibling's live wait", async () => {
  const harness = createHarness();
  try {
    const kept = await liveWait(harness, "kept dialog");
    const ended = await liveWait(harness, "ended dialog");
    assert.equal(harness.active().length, 2);

    await harness.manager.cancel(ended.taskId, "only this one is cancelled");
    assert.deepEqual(harness.active(), [{ taskId: kept.taskId, blockedSince: kept.since }], "the live wait is preserved");
    assert.equal(harness.manager.get(ended.taskId)!.blockedSince, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("revive retires the episode before the revived round can report", async () => {
  let writtenSessionPath = "";
  const harness = createHarness({
    runChild: async (childOptions, control) => {
      control.entered(childOptions);
      writtenSessionPath = join(childOptions.sessionDir, `${childOptions.sessionId}.jsonl`);
      writeFileSync(writtenSessionPath, "{}\n", "utf8");
      childOptions.onStarted?.(process.pid, writtenSessionPath);
      const now = new Date().toISOString();
      return childResult({ report: "first report", sessionPath: writtenSessionPath, startedAt: now, finishedAt: now });
    },
  });
  try {
    const spawned = harness.manager.spawn(request(harness, "revive retires the wait"), {});
    await harness.entered();
    const terminal = await settled(harness.manager, new AbortController(), spawned.task.taskId);
    const task = terminal!.task;
    assert.equal(task.status, "completed");
    assert.deepEqual(harness.active(), [], "a completed record is never in the active wait set");

    const revivePromise = harness.manager.revive(
      { taskId: task.taskId, message: "continue with the new brief" },
      new AbortController().signal,
    );
    // The revive body runs synchronously down to its first await, so the marker
    // and the published set must already be clean when control returns.
    assert.equal(task.blockedSince, undefined, "revive clears the wait before the round can run");
    assert.deepEqual(harness.active(), [], "no active wait survives into the revived round");

    const revived = await revivePromise;
    assert.equal(revived.task.status, "completed");
    assert.equal(revived.task.blockedSince, undefined);
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("a fresh host orphans an inherited run and retires its stale wait without redispatch", async () => {
  const taskId = "cccccccc-0000-0000-0000-000000000003";
  const since = Date.now() - 30_000;
  const harness = createHarness({
    seed: (store, paths) => {
      const at = new Date(since).toISOString();
      const sessionPath = join(paths.sessionDir, "restored.jsonl");
      writeFileSync(sessionPath, "{}\n", "utf8");
      store.upsert({
        taskId,
        parentSessionPath: paths.parentSessionPath,
        parentCwd: paths.workspace,
        role: "explorer",
        taskTitle: "restored waiting child",
        prompt: "seed",
        status: "running",
        createdAt: at,
        startedAt: at,
        updatedAt: at,
        currentPhase: "awaiting input",
        attemptNumber: 1,
        attempts: [{ attemptId: `a-${taskId}`, sessionId: taskId, status: "running", startedAt: at, sessionPath }],
        timeoutSeconds: 1800,
        authorizedPaths: [],
        pid: process.pid,
        childSessionPath: sessionPath,
        blockedSince: since,
        blockedKind: "sigma:prompt",
        blockedDetail: "restored dialog",
        reviveCount: 0,
        followUps: [],
        reviveHistory: [],
      } satisfies TaskRecord);
    },
    runChild: async () => { throw new Error("a recovered child must not be re-dispatched"); },
  });
  try {
    assert.deepEqual(harness.active(), [], "a new host cannot control the old process's wait");
    assert.equal(harness.manager.get(taskId)?.status, "orphaned");
    harness.manager.disposeWatch();
  } finally {
    cleanup(harness);
  }
});

test("a stale blocked residue on a terminal record is never published as active", async () => {
  const harness = createHarness();
  try {
    const spawned = harness.manager.spawn(request(harness, "terminal residue"), {});
    const child = await harness.entered();
    raiseWait(child);
    harness.finishChild("done");
    await settled(harness.manager, new AbortController(), spawned.task.taskId);
    const task = harness.manager.get(spawned.task.taskId)!;
    // A foreign write that skipped `persist`: the record reads terminal but the
    // field is set. The active set is derived from `isBlocked` (status-gated),
    // so it stays out.
    task.blockedSince = Date.now();
    task.blockedKind = "sigma:prompt";
    harness.manager.refreshBlocked();
    assert.deepEqual(harness.active(), [], "a settled task's residue is not an active wait");
  } finally {
    harness.finishChild();
    cleanup(harness);
  }
});

test("two managers publish isolated active sets (per parent session)", async () => {
  const first = createHarness({});
  const second = createHarness({});
  try {
    const a = await liveWait(first, "session A dialog");
    const b = await liveWait(second, "session B dialog");
    assert.deepEqual(first.active(), [{ taskId: a.taskId, blockedSince: a.since }]);
    assert.deepEqual(second.active(), [{ taskId: b.taskId, blockedSince: b.since }]);

    // Ending A's wait leaves B's published set untouched.
    await first.manager.cancel(a.taskId, "A only");
    assert.deepEqual(first.active(), []);
    assert.deepEqual(second.active(), [{ taskId: b.taskId, blockedSince: b.since }], "B's live wait is unaffected");
  } finally {
    first.finishChild();
    second.finishChild();
    cleanup(first);
    cleanup(second);
  }
});

// ─────────────────────────────── extension.ts wiring (source pin) ───────────────
//
// The core behaviour is covered above over the real `TaskManager`. This is a
// thin inventory of the one integration point the unit tests cannot reach: that
// The subagent extension builds a notifier *per runtime*, wires the manager's authoritative
// set to it, and never falls back to a shared/global notifier.
const MAIN_TS = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");

test("the subagent extension constructs one blocked notifier per runtime and syncs it to the manager", () => {
  assert.equal(
    (MAIN_TS.match(/new BlockedWaitNotifier\(/g) ?? []).length,
    1,
    "exactly one notifier construction, and it must live inside getRuntime (per session)",
  );
  assert.match(MAIN_TS, /onBlockedEpisodesChanged:\s*\(episodes\)\s*=>\s*blockedNotifier\.retainEpisodes\(episodes\)/);
  // The notifier must be built before the manager that synchronizes it, or its
  // constructor-time publish would reach an uninitialized callback.
  const notifierAt = MAIN_TS.indexOf("new BlockedWaitNotifier(");
  const managerAt = MAIN_TS.indexOf("new TaskManager(options)");
  assert.ok(notifierAt >= 0 && managerAt >= 0 && notifierAt < managerAt, "notifier before its manager");
});
