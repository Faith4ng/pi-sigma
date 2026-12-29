/**
 * V13: a *mid-run* `done` must not finalize a child that is still producing.
 *
 * Measured on a real supervisor (`node scripts/probe-blocked.ts`, 23/23): herdr can
 * publish `done` while the child is still streaming
 * (`3s:idle -> 24s:working -> 25s:done -> 131s:done`, with model text still
 * landing in the pane at 131.9s), and `done` is a herdr-derived state — pi's
 * reporter only ever sends `blocked|working|idle`. The old judgement turned that
 * into a permanent `missing_report` and threw the report away seconds later.
 *
 * These drive the *shipped* supervision loop through `__testOnly`
 * (`runtime/modules/subagent/pane-runner.ts`): only the two I/O sources — the herdr client and the
 * event socket — are substituted. The loop, `settledTranscript()`, the grace
 * window and the post-loop fallback block are production code.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tempDir, test as rawTest } from "../temp-dir.ts";
import { acknowledgeChild } from "./child-ready-fixture.ts";

// Wrap the harness so every drive() override is undone as soon as the test ends.
const test = (name: string, fn: Parameters<typeof rawTest>[1]) =>
  rawTest(name, async (context) => {
    try {
      await fn(context);
    } finally {
      while (driveRestores.length) driveRestores.pop()!();
    }
  });
import { runPaneChild, __testOnly, createDoneWindow, doneGraceMs, doneVerdict, DEFAULT_DONE_GRACE_MS } from "../../runtime/modules/subagent/pane-runner.ts";
import { invalidateSettingsCache, loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";
import type { ChildInterruptOutcome, ChildRunOptions, ProgressUpdate } from "../../runtime/modules/subagent/types.ts";
import { isolateAgentDir } from "../isolate-agent-dir.ts";

// The grace window and the librarian egress/provider values resolve through the
// settings layer, so the developer's real pi-sigma.json must not decide these
// suites. Point the agent dir at a throwaway directory for the whole process.
isolateAgentDir();

const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (...blocks: any[]) => ({ type: "message", message: { role: "assistant", content: blocks } });
const text = (value: string) => ({ type: "text", text: value });
const toolCall = () => ({ type: "toolCall", name: "read", arguments: {} });
const aborted = () => ({ type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } });
const toolAborted = () => ({
  type: "message",
  message: {
    role: "toolResult",
    toolName: "run",
    content: [{ type: "text", text: "status=aborted signal=SIGTERM" }],
    details: { status: "aborted", aborted: true, signal: "SIGTERM" },
  },
});
const assistantError = () => ({ type: "message", message: { role: "assistant", content: [], stopReason: "error" } });
const ordinaryToolResult = () => ({
  type: "message",
  message: { role: "toolResult", toolName: "run", content: [], details: { status: "passed", aborted: false } },
});

/** One poll of the scripted herdr: the status it reports, plus whatever the
 * "child" writes to its transcript at that moment. */
interface Step {
  status: string;
  append?: any[];
  live?: boolean;
  /** Synthetic monotonic time for interrupt-attribution tests. */
  clockMs?: number;
  reconnect?: boolean;
  stateChangeSeq?: number;
}

interface Fake {
  herdr: any;
  socket: any;
  notes: string[];
  statuses: string[];
  nowMs: () => number;
}

function makeFake(
  sessionDir: string,
  sessionId: string,
  steps: Step[],
  options: { appendAbortedOnInterrupt?: boolean; interruptEntries?: any[]; deliveryEntries?: any[]; historicalEntries?: any[] } = {},
): Fake {
  const statuses: string[] = [];
  const notes: string[] = [];
  let cursor = -1; // -1 = still in the readiness/delivery phase
  let live = true;
  let delivered = false;
  let interruptIssued = false;
  let nowMs = 0;
  let stateChangeSeq = 100;

  const transcript = (): string => {
    for (const name of readdirSync(sessionDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(sessionDir, name);
      try {
        const header = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]);
        if (header.type === "session" && header.id === sessionId) return path;
      } catch {
        /* a file being written: not ours */
      }
    }
    throw new Error(`no transcript for session ${sessionId} in ${sessionDir}`);
  };
  const append = (entries: any[]): void => {
    appendFileSync(transcript(), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  };
  const nextStep = (): Step => {
    cursor += 1;
    const step = steps[Math.min(cursor, steps.length - 1)];
    statuses.push(step.status);
    if (step.clockMs !== undefined) nowMs = step.clockMs;
    if (step.live !== undefined) live = step.live;
    if (step.stateChangeSeq !== undefined) stateChangeSeq = step.stateChangeSeq;
    if (step.reconnect) socket.emit("reconnected");
    if (step.append?.length) append(step.append);
    return step;
  };
  const agentFor = (status: string) => ({
    name: "fake-child",
    agent_status: status,
    // The transcript is the child's own file; report its real path so the
    // runner's `agent_session.value` shortcut matches what we are appending to.
    agent_session: { value: transcript() },
    state_labels: {},
    state_change_seq: stateChangeSeq,
    pane_id: "wT:pFake",
    tab_id: "wT:tFake",
  });

  let childEnv!: Record<string, string>;
  const herdr: any = {
    available: true,
    context: {
      available: true,
      socketPath: join(sessionDir, "fake-herdr.sock"),
      paneId: "wT:pParent",
      tabId: "wT:tParent",
      workspaceId: "wT",
    },
    owned: { claimTab: () => {}, releaseTab: () => {}, assertPane: () => {} },
    listAgents: () => [],
    listTabs: () => [],
    snapshot: () => ({ tabs: [], panes: [] }),
    processInfoAsync: async () => ({ pid: 4242, name: "pi" }),
    createChildTabAsync: async ({ label, env }: any) => {
      childEnv = env;
      return {
        tab: { tab_id: "wT:tFake", label, workspace_id: "wT" },
        pane: { pane_id: "wT:pFake", tab_id: "wT:tFake" },
      };
    },
    runInPaneUntil: async () => true,
    runInPane: () => {},
    runInPaneAsync: async () => {
      if (options.historicalEntries?.length) append(options.historicalEntries);
      acknowledgeChild(sessionDir, childEnv);
    },
    renamePaneAsync: async (_paneId: string, label: string) => {
      notes.push(`rename ${label}`);
    },
    closeTabAsync: async () => {},
    quit: () => {},
    interruptAsync: async () => {
      notes.push("interrupt");
      interruptIssued = true;
      if (options.appendAbortedOnInterrupt !== false) append(options.interruptEntries ?? [aborted()]);
    },
    readAgentAsync: async () => "fake pane tail",
    // The delivery contract is transcript-based, so a real append is what makes
    // `promptLanded()` hold — exactly the D17 rule the shipped code checks.
    promptAsync: async (_target: string, _prompt: string) => {
      append([user("the delivered task")]);
      if (options.deliveryEntries?.length) append(options.deliveryEntries);
      delivered = true;
      cursor = -1; // the supervision loop starts at step 0
      return {};
    },
    isPaneLive: () => live,
    isPaneLiveAsync: async () => live,
    getAsync: async () => agentFor(herdr.observingInterrupt
      ? (interruptIssued ? nextStep().status : (statuses[statuses.length - 1] ?? "idle"))
      : (delivered ? nextStep().status : "idle")),
  };

  const socket: any = Object.assign(new EventEmitter(), {
    connect: async () => {},
    subscribe: async () => {},
    watch: () => {},
    unwatch: () => {},
    prime: (_paneId: string, seq: number | undefined) => { notes.push(`prime ${seq}`); },
    close: () => {},
  });
  return { herdr, socket, notes, statuses, nowMs: () => nowMs };
}

interface DriveOptions {
  deliveryEntries?: any[];
  historicalEntries?: any[];
  interruptAtStatus?: string;
  manualInterruptAtStatus?: string;
  manualBeforeInterruptCall?: boolean;
  appendAbortedOnInterrupt?: boolean;
  interruptEntries?: any[];
  timeoutSeconds?: number;
}

/** Undo the settings each drive() call applied, in reverse order. */
const driveRestores: Array<() => void> = [];

async function drive(steps: Step[], env: Record<string, string> = {}, driveOptions: DriveOptions = {}): Promise<{
  result: Awaited<ReturnType<typeof runPaneChild>>;
  phases: string[];
  fake: Fake;
  interruptOutcome?: ChildInterruptOutcome;
  interruptObservations: Array<{ at: string; attributedTo: "this-call" | "transcript-evidence" }>;
}> {
  const sessionDir = tempDir("sigma-done-grace-");
  mkdirSync(sessionDir, { recursive: true });
  const sessionId = randomUUID();
  const taskId = randomUUID();
  // runPaneChild claims the child tab in the process-wide store; without this
  // redirect every driven run leaves a real /tmp/pi-sigma/tab-claims file.
  // `PI_SIGMA_TMP_ROOT` is runtime plumbing (where the tab-claim store lives) and
  // stays an env var. The grace window is configuration, so it is written to the
  // settings file for this run.
  const grace = env.PI_SIGMA_DONE_GRACE_MS;
  if (grace !== undefined) {
    const settings = loadSettings().settings;
    settings.supervision.doneGraceMs = Number(grace);
    saveSettings(settings);
    invalidateSettingsCache();
    // Scoped to this drive() call: a leaked window would decide the next test.
    driveRestores.push(() => {
      const restore = loadSettings().settings;
      restore.supervision.doneGraceMs = DEFAULT_DONE_GRACE_MS;
      saveSettings(restore);
      invalidateSettingsCache();
    });
  }
  const merged = { PI_SIGMA_TMP_ROOT: tempDir("sigma-done-grace-claims-") };
  const previous = { ...envSnapshot(Object.keys(merged)) };
  for (const [key, value] of Object.entries(merged)) process.env[key] = value;
  const fake = makeFake(sessionDir, sessionId, steps, {
    appendAbortedOnInterrupt: driveOptions.appendAbortedOnInterrupt,
    interruptEntries: driveOptions.interruptEntries,
    deliveryEntries: driveOptions.deliveryEntries,
    historicalEntries: driveOptions.historicalEntries,
  });
  __testOnly.herdrFactory = () => fake.herdr;
  __testOnly.socketFactory = () => fake.socket;
  __testOnly.nowMs = fake.nowMs;
  const phases: string[] = [];
  const options: ChildRunOptions = {
    role: "explorer",
    prompt: "Answer briefly.",
    name: "done-grace",
    cwd: sessionDir,
    workspaceRoot: sessionDir,
    scratchRoot: sessionDir,
    parentSessionPath: join(sessionDir, "parent.jsonl"),
    sessionDir,
    sessionId,
    taskId,
    timeoutSeconds: driveOptions.timeoutSeconds ?? 120,
    signal: new AbortController().signal,
    onProgress: (update: ProgressUpdate) => phases.push(update.phase),
  };
  let interruptSender: (() => Promise<any>) | undefined;
  const interruptObservations: Array<{ at: string; attributedTo: "this-call" | "transcript-evidence" }> = [];
  options.onInterruptReady = (sender) => { interruptSender = sender; };
  options.onInterrupted = (observation) => interruptObservations.push(observation);
  try {
    const pending = runPaneChild(options);
    let interruptOutcome: any;
    const interruptStatus = driveOptions.interruptAtStatus ?? driveOptions.manualInterruptAtStatus;
    if (interruptStatus) {
      const deadline = Date.now() + 10_000;
      while ((!interruptSender || !fake.statuses.includes(interruptStatus)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(interruptSender, "interrupt channel became ready");
      assert.ok(fake.statuses.includes(interruptStatus), `runner observed ${interruptStatus}`);
      if (driveOptions.manualInterruptAtStatus) await fake.herdr.interruptAsync("fake-child");
      else {
        if (driveOptions.manualBeforeInterruptCall) await fake.herdr.interruptAsync("fake-child");
        fake.herdr.observingInterrupt = true;
        try { interruptOutcome = await interruptSender!(); }
        finally { fake.herdr.observingInterrupt = false; }
      }
    }
    const result = await pending;
    return { result, phases, fake, interruptOutcome, interruptObservations };
  } finally {
    __testOnly.herdrFactory = null;
    __testOnly.socketFactory = null;
    __testOnly.nowMs = null;
    for (const key of Object.keys(merged)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function envSnapshot(names: string[]): Record<string, string | undefined> {
  const seen: Record<string, string | undefined> = {};
  for (const name of names) seen[name] = process.env[name];
  return seen;
}

// ── the defect ───────────────────────────────────────────────────────────────

const partialAbort = () => ({ type: "message", message: { role: "assistant", stopReason: "aborted", content: [text("partial streamed answer")] } });

test("native partial abort persisted during delivery is observed and cannot complete or retry the child", async () => {
  const { result, interruptObservations } = await drive([
    { status: "idle" }, { status: "idle", live: false },
  ], {}, { deliveryEntries: [partialAbort()] });
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.exitCode, 130);
  assert.equal(result.retryable, false);
  assert.notEqual(result.report, "partial streamed answer");
  assert.equal(interruptObservations.length, 1);
});

test("a nonempty native abort during supervision remains interrupted, not completed", async () => {
  const { result, interruptObservations } = await drive([
    { status: "working" }, { status: "idle", append: [partialAbort()] }, { status: "idle", live: false },
  ]);
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.retryable, false);
  assert.equal(interruptObservations.length, 1);
});

test("old resume interruption history is excluded while a fresh post-delivery answer still completes", async () => {
  const { result, interruptObservations } = await drive([
    { status: "idle", append: [assistant(text("fresh resumed answer"))] },
  ], {}, { historicalEntries: [user("old task"), partialAbort()] });
  assert.equal(result.report, "fresh resumed answer", result.stderr);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(interruptObservations, []);
});

test("an abort and its fresh continuation in one polling batch preserve the later report", async () => {
  const { result, interruptObservations } = await drive([
    { status: "idle", append: [partialAbort(), user("continue"), assistant(text("fresh batched report"))] },
  ], {}, { timeoutSeconds: 3 });
  assert.equal(result.report, "fresh batched report", result.stderr);
  assert.equal(result.exitCode, 0);
  assert.equal(interruptObservations.length, 1);
});

test("reconnect re-primes the event watermark only from a snapshot requested after recovery", async () => {
  const { result, fake } = await drive([
    { status: "working", reconnect: true, stateChangeSeq: 1 },
    { status: "working", stateChangeSeq: 2 },
    { status: "idle", append: [assistant(text("recovered report"))] },
  ]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.report, "recovered report");
  assert.deepEqual(fake.notes.filter((note) => note.startsWith("prime ")), ["prime 100", "prime 2"]);
  assert.match(result.stderr, /refreshing authoritative pane state/);
});

test("a mid-run done keeps polling and still returns the report the child writes later", async () => {
  const { result, phases, fake } = await drive([
    { status: "working" },
    { status: "done" }, // herdr settles early — the child is still producing
    { status: "working", append: [assistant(text("looking now"), toolCall())] },
    { status: "idle", append: [assistant(text("## Report\n\nall good"))] },
  ]);

  assert.notEqual(result.failureKind, "missing_report", `stderr: ${result.stderr}`);
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(result.report, "## Report\n\nall good");
  assert.ok(fake.statuses.includes("done"), "the scripted done was actually reached");
  assert.ok(
    phases.some((phase) => /mid-run done/i.test(phase)),
    `the grace window has to be visible on the board: ${phases.join(" | ")}`,
  );
  assert.equal(
    result.stderr.includes("status settled without a final assistant report"),
    false,
    "a child that was still working must not be written off",
  );
});

test("the grace is bounded: a done with no report still ends in missing_report, after the window", async () => {
  const started = Date.now();
  const { result } = await drive(
    [{ status: "working" }, { status: "done" }, { status: "done" }, { status: "done" }],
    { PI_SIGMA_DONE_GRACE_MS: "100" },
  );
  const waitedMs = Date.now() - started;

  assert.equal(result.failureKind, "missing_report");
  assert.equal(result.exitCode, 1);
  assert.equal(result.report, "");
  assert.ok(result.stderr.includes("mid-run done"), result.stderr);
  // The extra beat (2s) is inside the window; the point is that the loop did not
  // poll a second 1.5s tick *after* the window had already run out.
  assert.ok(waitedMs < 15_000, `grace should have closed fast, took ${waitedMs}ms`);
});

test("PI_SIGMA_DONE_GRACE_MS=0 restores the old immediate judgement", async () => {
  const { result } = await drive(
    [{ status: "working" }, { status: "done" }, { status: "idle", append: [assistant(text("late report"))] }],
    { PI_SIGMA_DONE_GRACE_MS: "0" },
  );
  assert.equal(result.failureKind, "missing_report");
  assert.equal(result.exitCode, 1);
});

// ── explicit parent interrupt: run-owned terminal hold ──────────────────────

test("interrupt refuses a blocked human dialog before sending ESC", async () => {
  const { interruptOutcome } = await drive(
    [{ status: "blocked" }],
    {},
    { interruptAtStatus: "blocked", timeoutSeconds: 1 },
  );
  assert.equal(interruptOutcome?.took, false);
  assert.equal(interruptOutcome?.before, "blocked");
  assert.match(interruptOutcome?.reason ?? "", /human to answer/);
});

test("an aborted record already present at call time is attributed as already-interrupted and sends no second ESC", async () => {
  const { result, interruptOutcome, fake } = await drive(
    [
      { status: "working" },
      { status: "idle" },
      { status: "idle", append: [assistant(text("report after manual ESC"))] },
    ],
    {},
    { interruptAtStatus: "working", manualBeforeInterruptCall: true },
  );
  assert.equal(interruptOutcome?.took, true);
  assert.equal(interruptOutcome?.attributedTo, "already-interrupted");
  assert.equal(fake.notes.filter((note) => note === "interrupt").length, 1, "only the simulated human ESC was sent");
  assert.equal(result.report, "report after manual ESC");
});

test("parent ESC to idle holds the run until a post-interrupt report arrives", async () => {
  const { result, interruptOutcome, fake } = await drive(
    [
      { status: "working" },
      { status: "idle" },
      { status: "idle" },
      { status: "idle", append: [assistant(text("## Report\n\nredirect complete"))] },
    ],
    {},
    { interruptAtStatus: "working" },
  );

  assert.equal(interruptOutcome?.took, true);
  assert.equal(fake.notes.filter((note) => note === "interrupt").length, 1, "the active interrupt closure sends one ESC");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.report, "## Report\n\nredirect complete");
  assert.match(result.stderr, /interrupt evidence observed/);
});

test("parent tool-aborted evidence starts one report epoch and ignores the trailing assistant error", async () => {
  const { result, interruptOutcome, interruptObservations } = await drive(
    [
      { status: "working", append: [assistant(text("pre-interrupt partial report"))] },
      { status: "idle" },
      { status: "idle", append: [assistant(text("fresh report after tool interruption"))] },
    ],
    {},
    { interruptAtStatus: "working", interruptEntries: [toolAborted(), assistantError()] },
  );

  assert.equal(interruptOutcome?.took, true);
  assert.equal(interruptOutcome?.via, "aborted-record");
  assert.equal(interruptOutcome?.abortedRecord, true);
  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["this-call"]);
  assert.equal(result.report, "fresh report after tool interruption");
  assert.notEqual(result.report, "pre-interrupt partial report");
});

test("human tool-aborted evidence is attributed to the transcript and fences old text", async () => {
  const { result, interruptObservations } = await drive(
    [
      { status: "working", append: [assistant(text("old partial before human ESC"))] },
      { status: "idle" },
      { status: "idle", append: [assistant(text("human tool-interrupt recovery report"))] },
    ],
    {},
    { manualInterruptAtStatus: "working", interruptEntries: [toolAborted(), assistantError()] },
  );

  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.report, "human tool-interrupt recovery report");
  assert.notEqual(result.report, "old partial before human ESC");
});

test("ordinary tool results and assistant errors are not interruption evidence", async () => {
  const { result, interruptObservations } = await drive(
    [
      { status: "working" },
      { status: "done", append: [ordinaryToolResult(), assistantError()] },
    ],
    { PI_SIGMA_DONE_GRACE_MS: "0" },
  );

  assert.deepEqual(interruptObservations, []);
  assert.equal(result.failureKind, "missing_report");
  assert.doesNotMatch(result.stderr, /interrupt evidence observed/);
});

test("a status-confirmed ESC claims a delayed aborted record inside the attribution window", async () => {
  const { result, interruptOutcome, interruptObservations } = await drive(
    [
      { status: "working", clockMs: 0 },
      { status: "idle", clockMs: 100 }, // confirms the call before JSONL flush
      { status: "idle", clockMs: 9_999, append: [aborted()] },
      { status: "idle", clockMs: 10_000, append: [assistant(text("report after delayed abort"))] },
    ],
    {},
    { interruptAtStatus: "working", appendAbortedOnInterrupt: false },
  );

  assert.equal(interruptOutcome?.via, "status");
  assert.equal(interruptOutcome?.abortedRecord, false);
  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["this-call"]);
  assert.equal(result.report, "report after delayed abort");
});

test("an aborted record after the attribution deadline is transcript evidence", async () => {
  const { result, interruptOutcome, interruptObservations } = await drive(
    [
      { status: "working", clockMs: 0 },
      { status: "idle", clockMs: 100 }, // confirms the call before JSONL flush
      { status: "idle", clockMs: 10_001, append: [aborted()] },
      { status: "idle", clockMs: 10_002, append: [assistant(text("report after late human abort"))] },
    ],
    {},
    { interruptAtStatus: "working", appendAbortedOnInterrupt: false },
  );

  assert.equal(interruptOutcome?.via, "status");
  assert.equal(interruptOutcome?.abortedRecord, false);
  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
  assert.equal(result.report, "report after late human abort");
});

test("parent ESC to done outlives done grace while the pane remains live", async () => {
  const { result, interruptOutcome } = await drive(
    [{ status: "working" }, { status: "done" }, { status: "done" }],
    { PI_SIGMA_DONE_GRACE_MS: "0" },
    { interruptAtStatus: "working", timeoutSeconds: 1 },
  );

  assert.equal(interruptOutcome?.took, true);
  assert.equal(result.failureKind, "wall_timeout", result.stderr);
  assert.notEqual(result.failureKind, "missing_report");
  assert.match(result.stderr, /interrupt evidence observed/);
});

test("assistant text already on disk before parent interruption is never accepted as the new final report", async () => {
  const { result } = await drive(
    [
      { status: "working", append: [assistant(text("half of the old answer"))] },
      { status: "idle" },
      { status: "idle" },
      { status: "idle", append: [assistant(text("fresh final report"))] },
    ],
    {},
    { interruptAtStatus: "working" },
  );

  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.report, "fresh final report");
  assert.notEqual(result.report, "half of the old answer");
});

test("a human ESC is recognized from transcript evidence and fences off pre-interrupt text", async () => {
  const { result, interruptObservations } = await drive(
    [
      { status: "working", append: [assistant(text("old partial answer"))] },
      { status: "idle" },
      { status: "idle", append: [assistant(text("human-interrupt recovery report"))] },
    ],
    {},
    { manualInterruptAtStatus: "working" },
  );

  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.report, "human-interrupt recovery report");
  assert.notEqual(result.failureKind, "missing_report");
  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
});

test("a dead pane after parent interruption cancels the run without authorizing a sibling retry", async () => {
  const { result, interruptOutcome } = await drive(
    [{ status: "working" }, { status: "idle", live: false }],
    {},
    { interruptAtStatus: "working", timeoutSeconds: 5 },
  );

  assert.equal(interruptOutcome?.took, true);
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.exitCode, 130);
  assert.equal(result.infraFailure, false);
  assert.equal(result.retryable, false);
});

test("a dead pane after status-confirmed parent ESC cancels even before an aborted record is flushed", async () => {
  const { result, interruptOutcome } = await drive(
    [{ status: "working" }, { status: "idle", live: false }],
    {},
    { interruptAtStatus: "working", appendAbortedOnInterrupt: false, timeoutSeconds: 5 },
  );

  assert.equal(interruptOutcome?.took, true);
  assert.equal(interruptOutcome?.via, "status");
  assert.equal(interruptOutcome?.abortedRecord, false);
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.exitCode, 130);
  assert.equal(result.infraFailure, false);
  assert.equal(result.retryable, false);
});

test("a dead pane after a human assistant abort never becomes retryable infrastructure failure", async () => {
  const { result, interruptObservations } = await drive([
    { status: "working" },
    { status: "working", live: false, append: [aborted()] },
  ]);

  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.exitCode, 130);
  assert.equal(result.infraFailure, false);
  assert.equal(result.retryable, false);
});

test("a dead pane after an aborted tool result never becomes retryable infrastructure failure", async () => {
  const { result, interruptObservations } = await drive([
    { status: "working" },
    { status: "working", live: false, append: [toolAborted(), assistantError()] },
  ]);

  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
  assert.equal(result.cancelled, true, result.stderr);
  assert.equal(result.exitCode, 130);
  assert.equal(result.infraFailure, false);
  assert.equal(result.retryable, false);
});

test("a vanished pane without interruption evidence remains a retryable premature exit", async () => {
  const { result, interruptObservations } = await drive([
    { status: "working" },
    { status: "working", live: false },
  ]);

  assert.deepEqual(interruptObservations, []);
  assert.equal(result.cancelled, false, result.stderr);
  assert.equal(result.failureKind, "premature_exit");
  assert.equal(result.exitCode, 1);
  assert.equal(result.infraFailure, true);
  assert.equal(result.retryable, true);
});

test("an accepted final report after interruption still completes even when the pane then closes", async () => {
  const { result, interruptObservations } = await drive([
    { status: "working", append: [aborted()] },
    { status: "idle", live: false, append: [user("finish after the pause"), assistant(text("new final report"))] },
  ]);

  assert.deepEqual(interruptObservations.map((entry) => entry.attributedTo), ["transcript-evidence"]);
  assert.equal(result.cancelled, false, result.stderr);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report, "new final report");
  assert.equal(result.infraFailure, false);
  assert.equal(result.retryable, false);
});

// ── the knobs and the backstops the loop above relies on ──────────────────────

test("the done grace window defaults to 30s, allows 0 as the kill switch, and clamps junk", () => {
  assert.equal(DEFAULT_DONE_GRACE_MS, 30_000);
  assert.equal(doneGraceMs(), DEFAULT_DONE_GRACE_MS);
  const write = (value: unknown) => {
    const current = loadSettings().settings;
    (current.supervision as { doneGraceMs: unknown }).doneGraceMs = value;
    saveSettings(current);
    invalidateSettingsCache();
  };
  write(0);
  assert.equal(doneGraceMs(), 0, "0 must mean 'old behaviour', not 'default'");
  write(45_000);
  assert.equal(doneGraceMs(), 45_000);
  // An unparseable value is clamped on load, never propagated. `-1` and `null`
  // clamp to the legal floor (0), which is a value, not a fallback.
  for (const junk of ["abc", "NaN", "Infinity", null]) {
    write(junk);
    assert.equal(doneGraceMs(), DEFAULT_DONE_GRACE_MS, String(junk));
  }
  write(-1);
  assert.equal(doneGraceMs(), 0, "a negative window clamps to the legal floor");
});

test("the grace is measured on a monotonic clock and closes on a dead pane immediately", () => {
  let now = 1_000;
  const window = createDoneWindow(30_000, () => now);
  assert.equal(window.seenAtMs, null, "the window opens at the first sighting, not at spawn");

  now = 5_000;
  assert.deepEqual(doneVerdict(window, true), { kind: "grace", elapsedMs: 0, remainingMs: 30_000 });
  assert.equal(window.seenAtMs, 5_000, "the first done is the one that starts the window");

  // A wall-clock style jump backwards must not buy an endless window.
  now = 40_000;
  assert.deepEqual(doneVerdict(window, true), { kind: "missing_report", elapsedMs: 35_000, reason: "grace_expired" });

  const dead = createDoneWindow(30_000, () => 100);
  assert.deepEqual(doneVerdict(dead, false), { kind: "missing_report", elapsedMs: 0, reason: "pane_dead" });

  const off = createDoneWindow(0, () => 100);
  assert.deepEqual(doneVerdict(off, true), { kind: "missing_report", elapsedMs: 0, reason: "disabled" });
  assert.equal(off.seenAtMs, null, "a disabled window is never opened");
});

