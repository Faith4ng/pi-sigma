/**
 * V13: a *mid-run* `done` must not finalize a child that is still producing.
 *
 * Measured on a real supervisor (`npm run probe:blocked`, 23/23): herdr can
 * publish `done` while the child is still streaming
 * (`3s:idle -> 24s:working -> 25s:done -> 131s:done`, with model text still
 * landing in the pane at 131.9s), and `done` is a herdr-derived state — pi's
 * reporter only ever sends `blocked|working|idle`. The old judgement turned that
 * into a permanent `missing_report` and threw the report away seconds later.
 *
 * These drive the *shipped* supervision loop through `__testOnly`
 * (`runtime/pane-runner.ts`): only the two I/O sources — the herdr client and the
 * event socket — are substituted. The loop, `settledTranscript()`, the grace
 * window and the post-loop fallback block are production code.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tempDir, test } from "./temp-dir.ts";
import { runPaneChild, __testOnly, createDoneWindow, doneGraceMs, doneVerdict, DEFAULT_DONE_GRACE_MS } from "../runtime/pane-runner.ts";
import type { ChildRunOptions, ProgressUpdate } from "../runtime/types.ts";

const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (...blocks: any[]) => ({ type: "message", message: { role: "assistant", content: blocks } });
const text = (value: string) => ({ type: "text", text: value });
const toolCall = () => ({ type: "toolCall", name: "read", arguments: {} });

/** One poll of the scripted herdr: the status it reports, plus whatever the
 * "child" writes to its transcript at that moment. */
interface Step {
  status: string;
  append?: any[];
  live?: boolean;
}

interface Fake {
  herdr: any;
  socket: any;
  notes: string[];
  statuses: string[];
}

function makeFake(sessionDir: string, sessionId: string, steps: Step[]): Fake {
  const statuses: string[] = [];
  const notes: string[] = [];
  let cursor = -1; // -1 = still in the readiness/delivery phase
  let live = true;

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
    if (step.live !== undefined) live = step.live;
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
    state_change_seq: 1,
    pane_id: "wT:pFake",
    tab_id: "wT:tFake",
  });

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
    processInfo: () => ({ pid: 4242, name: "pi" }),
    createChildTab: ({ label }: any) => ({
      tab: { tab_id: "wT:tFake", label, workspace_id: "wT" },
      pane: { pane_id: "wT:pFake", tab_id: "wT:tFake" },
    }),
    runInPaneUntil: async () => true,
    runInPane: () => {},
    renamePane: (_paneId: string, label: string) => {
      notes.push(`rename ${label}`);
    },
    closeTab: () => {},
    quit: () => {},
    interrupt: () => {
      notes.push("interrupt");
    },
    readAgent: () => "fake pane tail",
    // The delivery contract is transcript-based, so a real append is what makes
    // `promptLanded()` hold — exactly the D17 rule the shipped code checks.
    promptAsync: async (_target: string, _prompt: string) => {
      append([user("the delivered task")]);
      cursor = 0; // the supervision loop starts at step 0
      return {};
    },
    isPaneLive: () => live,
    get: () => agentFor(statuses[statuses.length - 1] ?? "idle"),
    getAsync: async () => agentFor(cursor < 0 ? "idle" : nextStep().status),
  };

  const socket: any = {
    on: () => {},
    connect: async () => {},
    subscribe: async () => {},
    watch: () => {},
    unwatch: () => {},
    prime: () => {},
    close: () => {},
    removeAllListeners: () => {},
  };
  return { herdr, socket, notes, statuses };
}

async function drive(steps: Step[], env: Record<string, string> = {}): Promise<{
  result: Awaited<ReturnType<typeof runPaneChild>>;
  phases: string[];
  fake: Fake;
}> {
  const sessionDir = tempDir("sigma-done-grace-");
  mkdirSync(sessionDir, { recursive: true });
  const sessionId = randomUUID();
  const taskId = randomUUID();
  // runPaneChild claims the child tab in the process-wide store; without this
  // redirect every driven run leaves a real /tmp/pi-sigma/tab-claims file.
  const merged = { PI_SIGMA_TMP_ROOT: tempDir("sigma-done-grace-claims-"), ...env };
  const previous = { ...envSnapshot(Object.keys(merged)) };
  for (const [key, value] of Object.entries(merged)) process.env[key] = value;
  const fake = makeFake(sessionDir, sessionId, steps);
  __testOnly.herdrFactory = () => fake.herdr;
  __testOnly.socketFactory = () => fake.socket;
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
    timeoutSeconds: 120,
    signal: new AbortController().signal,
    onProgress: (update: ProgressUpdate) => phases.push(update.phase),
  };
  try {
    const result = await runPaneChild(options);
    return { result, phases, fake };
  } finally {
    __testOnly.herdrFactory = null;
    __testOnly.socketFactory = null;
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

// ── the knobs and the backstops the loop above relies on ──────────────────────

test("PI_SIGMA_DONE_GRACE_MS defaults to 30s, allows 0 as the kill switch, never propagates junk", () => {
  assert.equal(DEFAULT_DONE_GRACE_MS, 30_000);
  assert.equal(doneGraceMs({}), DEFAULT_DONE_GRACE_MS);
  assert.equal(doneGraceMs({ PI_SIGMA_DONE_GRACE_MS: "" }), DEFAULT_DONE_GRACE_MS);
  assert.equal(doneGraceMs({ PI_SIGMA_DONE_GRACE_MS: " 0 " }), 0, "0 must mean 'old behaviour', not 'default'");
  assert.equal(doneGraceMs({ PI_SIGMA_DONE_GRACE_MS: "45000" }), 45_000);
  assert.equal(doneGraceMs({ PI_SIGMA_DONE_GRACE_MS: "45.9" }), 45, "floored, never fractional");
  for (const junk of ["abc", "NaN", "-1", "12.5.7", "Infinity", " "]) {
    assert.equal(doneGraceMs({ PI_SIGMA_DONE_GRACE_MS: junk }), DEFAULT_DONE_GRACE_MS, junk);
  }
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

