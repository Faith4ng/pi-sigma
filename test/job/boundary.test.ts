/**
 * Boundary tests for the local job/build module.
 *
 * These exercise exact limits, malformed and missing records, deadline and
 * cancellation boundaries, retention budget edges and reload handoff rules.
 * They deliberately use plain temp directories (not createBuildDir), because
 * the private-directory ownership check is POSIX-only while the state machine
 * and persistence helpers are platform-independent.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isolateAgentDir } from "../isolate-agent-dir.ts";
import { tempDir, test } from "../temp-dir.ts";

isolateAgentDir();

import {
  cancellationRequested,
  hasSavedBuildOutcome,
  jobDir,
  jobKind,
  listBuilds,
  procStartTime,
  readBuildJson,
  readBuildStatus,
  sessionName,
  taskRoot,
  writeBuildJson,
  type BuildJob,
  type BuildOwner,
  type BuildResult,
  type BuildStatus,
  type BuildView,
  type BuildViewResult,
} from "../../runtime/modules/job/store.ts";
import { finalizeBuildView } from "../../runtime/modules/job/retention.ts";
import { canAutoCloseBuildView, findExecutable, finishBuildView } from "../../runtime/modules/job/terminal.ts";
import {
  openSubscriptions,
  sameOwner,
  saveForReload,
  type JobSubscriptions,
} from "../../runtime/modules/job/subscriptions.ts";
import { buildOwner, formatBuild } from "../../runtime/modules/job/extension.ts";

const owner: BuildOwner = { sessionId: "session-origin", sessionFile: "/tmp/origin.jsonl" };

function job(over: Partial<BuildJob> = {}): BuildJob {
  return {
    version: 1,
    id: randomUUID(),
    owner,
    cwd: "/tmp/work",
    argv: ["true"],
    title: "fixture",
    createdAt: 1,
    deadlineAt: Date.now() + 60_000,
    tmux: "/example/tmux",
    herdr: { binary: "/example/herdr", socket: "/example/herdr.sock", identity: "fixture" },
    ...over,
  };
}

const success: BuildResult = {
  outcome: "succeeded",
  startedAt: 10,
  finishedAt: 20,
  exitCode: 0,
  signal: null,
  logSaved: true,
};

const view: BuildView = { tabId: "w1:t2", paneId: "w1:p2", workspaceId: "w1", label: "job: fixture" };

// ───────────────────────────────────────────────────────────────── store ──

test("jobKind and sessionName treat only the exact job kind as a job", () => {
  assert.equal(jobKind(job({ kind: "job" })), "job");
  assert.equal(sessionName(job({ kind: "job" })), "job");
  for (const kind of ["build", undefined, "JOB", "job ", "", "other"]) {
    assert.equal(jobKind(job({ kind: kind as never })), "build", String(kind));
    assert.equal(sessionName(job({ kind: kind as never })), "build", String(kind));
  }
});

test("jobDir accepts only a canonical full UUID and rejects near-misses", () => {
  const root = "/tmp/job-root";
  const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  assert.equal(jobDir(root, id), join(root, id));
  for (const bad of [
    "", id.toUpperCase(), id.slice(1), `${id}0`, `{${id}}`, `../${id}`,
    id.replace(/-/g, ""), 123, null, undefined,
  ]) {
    assert.throws(() => jobDir(root, bad as never), /full Pi Sigma build ID/, String(bad));
  }
});

test("taskRoot uses only an absolute XDG_STATE_HOME and otherwise falls back home", () => {
  const previous = process.env.XDG_STATE_HOME;
  const absolute = tempDir("pi-sigma-job-root-");
  try {
    process.env.XDG_STATE_HOME = absolute;
    assert.equal(taskRoot("build"), join(absolute, "pi-sigma", "builds"));
    assert.equal(taskRoot("job"), join(absolute, "pi-sigma", "jobs"));

    process.env.XDG_STATE_HOME = "relative/state";
    assert.equal(taskRoot("job"), join(homedir(), ".local", "state", "pi-sigma", "jobs"));

    process.env.XDG_STATE_HOME = "";
    assert.equal(taskRoot("build"), join(homedir(), ".local", "state", "pi-sigma", "builds"));

    delete process.env.XDG_STATE_HOME;
    assert.equal(taskRoot("job"), join(homedir(), ".local", "state", "pi-sigma", "jobs"));
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("readBuildJson distinguishes missing, malformed, empty and null documents", () => {
  const dir = tempDir("pi-sigma-job-json-");
  assert.equal(readBuildJson(dir, "missing.json"), undefined);
  writeFileSync(join(dir, "bad.json"), "{");
  assert.throws(() => readBuildJson(dir, "bad.json"));
  writeFileSync(join(dir, "empty.json"), "");
  assert.throws(() => readBuildJson(dir, "empty.json"));
  writeBuildJson(dir, "null.json", null);
  assert.equal(readBuildJson(dir, "null.json"), null);
});

test("writeBuildJson replaces an existing document and leaves no temp files", () => {
  const dir = tempDir("pi-sigma-job-json-replace-");
  writeBuildJson(dir, "state.json", { revision: 1 });
  writeBuildJson(dir, "state.json", { revision: 2 });
  assert.deepEqual(readBuildJson(dir, "state.json"), { revision: 2 });
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp")), []);
});

test("hasSavedBuildOutcome requires a valid result, logSaved true and a durable outcome", () => {
  for (const outcome of ["succeeded", "failed", "timed_out", "cancelled"] as const) {
    assert.equal(hasSavedBuildOutcome({ ...success, outcome }), true, outcome);
    assert.equal(hasSavedBuildOutcome({ ...success, outcome, logSaved: false }), false, outcome);
  }
  for (const outcome of ["unknown", "not_started"] as const) {
    assert.equal(hasSavedBuildOutcome({ ...success, outcome }), false, outcome);
  }
  assert.equal(hasSavedBuildOutcome(undefined), false);
  assert.equal(hasSavedBuildOutcome({ ...success, logSaved: undefined as never }), false);
  assert.equal(hasSavedBuildOutcome({ ...success, outcome: "bogus" as never }), false);
});

test("build status boundaries: deadline, cancellation and unknown runner identity", () => {
  // Future deadline: submitted, then cancelled state when the request exists.
  const future = tempDir("pi-sigma-job-status-future-");
  const active = job({ deadlineAt: Date.now() + 60_000 });
  assert.equal(readBuildStatus(future, active).state, "submitted");
  writeBuildJson(future, "dispatch.json", { note: "dispatch note" });
  assert.equal(readBuildStatus(future, active).note, "dispatch note");
  writeBuildJson(future, "cancel.json", { requestedAt: 1 });
  assert.equal(readBuildStatus(future, active).state, "cancelling");
  assert.equal(cancellationRequested(future), true);

  // Past deadline without a start: unknown, preferring the dispatch note.
  const past = tempDir("pi-sigma-job-status-past-");
  const expired = job({ deadlineAt: Date.now() - 1 });
  const noFiles = readBuildStatus(past, expired);
  assert.equal(noFiles.state, "unknown");
  assert.match(noFiles.note ?? "", /No start or result/);
  writeBuildJson(past, "dispatch.json", { note: "dispatch survived" });
  assert.equal(readBuildStatus(past, expired).note, "dispatch survived");

  // A start record whose identity cannot be verified never reads as running.
  const started = tempDir("pi-sigma-job-status-started-");
  writeBuildJson(started, "started.json", { pid: 999_999, startTime: "not-this-process", startedAt: 1 });
  const mismatch = readBuildStatus(started, active);
  assert.equal(mismatch.state, "unknown");
  assert.match(mismatch.note ?? "", /Runner disappeared/);
  writeBuildJson(started, "started.json", { pid: 999_999, startTime: "", startedAt: 1 });
  assert.equal(readBuildStatus(started, active).state, "unknown");
});

test("readBuildStatus rejects malformed result records and ignores malformed view receipts", () => {
  const dir = tempDir("pi-sigma-job-status-result-");
  const buildJob = job({ kind: "build" });

  writeBuildJson(dir, "result.json", success);
  assert.equal(readBuildStatus(dir, buildJob).state, "succeeded");

  for (const badResult of [
    {}, { outcome: "bogus" }, { ...success, finishedAt: "20" }, { ...success, logSaved: "yes" },
    { ...success, exitCode: 1.5 }, { ...success, startedAt: Number.NaN },
  ]) {
    writeBuildJson(dir, "result.json", badResult);
    const status = readBuildStatus(dir, buildJob);
    assert.equal(status.state, "unknown", JSON.stringify(badResult));
    assert.equal(status.result, undefined, JSON.stringify(badResult));
    assert.match(status.note ?? "", /Could not read the build's structured state/);
  }

  writeFileSync(join(dir, "result.json"), "{");
  assert.equal(readBuildStatus(dir, buildJob).state, "unknown");

  writeBuildJson(dir, "result.json", success);
  writeBuildJson(dir, "view-result.json", { state: "unconfirmed", note: "tab cleanup nope" });
  const withNote = readBuildStatus(dir, job({ kind: "job" }));
  assert.equal(withNote.state, "succeeded");
  assert.equal(withNote.viewNote, "tab cleanup nope");
  assert.equal(readBuildStatus(dir, buildJob).viewNote, undefined, "builds do not read the job view receipt");

  writeFileSync(join(dir, "view-result.json"), "{");
  assert.equal(readBuildStatus(dir, job({ kind: "job" })).viewNote, undefined);
});

test("listBuilds returns an empty list for a missing root and refuses a file root", () => {
  const root = tempDir("pi-sigma-job-list-");
  assert.deepEqual(listBuilds(join(root, "missing"), owner), []);
  const fileRoot = join(root, "not-a-directory");
  writeFileSync(fileRoot, "x");
  assert.throws(() => listBuilds(fileRoot, owner), /private directory/);
});

test("procStartTime rejects unsafe or impossible pids before touching /proc", () => {
  for (const pid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1, 1.5, 2 ** 53]) {
    assert.equal(procStartTime(pid), undefined, String(pid));
  }
});

// ───────────────────────────────────────────────────────────── retention ──

test("finalizeBuildView rejects out-of-range job retention budgets without touching the view", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  const dir = tempDir("pi-sigma-job-retention-invalid-");
  writeBuildJson(dir, "view.json", view);
  writeBuildJson(dir, "result.json", success);
  for (const bad of [-1, 1.5, 86_400_001, Number.NaN, "100"]) {
    let finishCalls = 0;
    await finalizeBuildView(dir, job({ kind: "job", finishedPaneTtlMs: bad as never }), success, async () => {
      finishCalls += 1;
      return "closed";
    });
    assert.equal(finishCalls, 0, String(bad));
    const receipt = readBuildJson<BuildViewResult>(dir, "view-result.json");
    assert.equal(receipt?.state, "unconfirmed", String(bad));
    assert.match(receipt?.note ?? "", /invalid/i);
  }
});

test("finalizeBuildView boundaries: max TTL, build kind, missing view and unsaved results", async () => {
  const dir = tempDir("pi-sigma-job-retention-boundaries-");
  writeBuildJson(dir, "view.json", view);
  writeBuildJson(dir, "result.json", success);

  const seen: Array<Parameters<typeof finishBuildView>[3]> = [];
  await finalizeBuildView(dir, job({ kind: "job", finishedPaneTtlMs: 86_400_000 }), success, async (_d, _j, _r, options) => {
    seen.push(options);
    return "closed";
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.deferClose, true, "the maximum accepted TTL still defers the close");
  assert.deepEqual(seen[0]?.expectedView, view);
  assert.equal(readBuildJson<BuildViewResult>(dir, "view-result.json")?.state, "closed");

  seen.length = 0;
  await finalizeBuildView(dir, job({ kind: "build", finishedPaneTtlMs: 30_000 }), success, async (_d, _j, _r, options) => {
    seen.push(options);
    return "closed";
  });
  assert.deepEqual(seen, [undefined], "builds never receive the job retention option");

  const noView = tempDir("pi-sigma-job-retention-no-view-");
  writeBuildJson(noView, "result.json", success);
  let finishCalls = 0;
  await finalizeBuildView(noView, job({ kind: "job", finishedPaneTtlMs: 1_000 }), success, async () => {
    finishCalls += 1;
    return "closed";
  });
  assert.equal(finishCalls, 0);
  assert.equal(readBuildJson<BuildViewResult>(noView, "view-result.json")?.state, "detached");

  writeBuildJson(dir, "view.json", view);
  seen.length = 0;
  await finalizeBuildView(dir, job({ kind: "job", finishedPaneTtlMs: 1_000 }), { ...success, logSaved: false }, async (_d, _j, _r, options) => {
    seen.push(options);
    return "kept";
  });
  assert.deepEqual(seen, [undefined], "an unsaved result is never scheduled for retention");
  assert.equal(readBuildJson<BuildViewResult>(dir, "view-result.json")?.state, "kept");
});

test("view cleanup errors become a bounded unconfirmed receipt", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  const dir = tempDir("pi-sigma-job-retention-error-");
  writeBuildJson(dir, "view.json", view);
  writeBuildJson(dir, "result.json", success);
  await finalizeBuildView(dir, job({ kind: "job", finishedPaneTtlMs: 1_000 }), success, async () => {
    throw new Error("x".repeat(500));
  });
  const receipt = readBuildJson<BuildViewResult>(dir, "view-result.json");
  assert.equal(receipt?.state, "unconfirmed");
  assert.equal(receipt?.note?.length, 300);
});

// ────────────────────────────────────────────────────────────── terminal ──

test("auto-close boundaries: opening expiry, focused flag and terminal outcomes", () => {
  assert.equal(canAutoCloseBuildView(false, view, success, 10), true);
  assert.equal(canAutoCloseBuildView(true, view, success, 10), false);
  assert.equal(canAutoCloseBuildView(undefined, view, success, 10), false);

  for (const outcome of ["succeeded", "failed", "timed_out", "cancelled"] as const) {
    assert.equal(canAutoCloseBuildView(false, view, { ...success, outcome }, 10), true, outcome);
    assert.equal(canAutoCloseBuildView(false, view, { ...success, outcome, logSaved: false }, 10), false, outcome);
  }
  for (const outcome of ["unknown", "not_started"] as const) {
    assert.equal(canAutoCloseBuildView(false, view, { ...success, outcome }, 10), false, outcome);
  }

  assert.equal(canAutoCloseBuildView(false, { ...view, openingUntil: 10 }, success, 10), true, "exact expiry is closable");
  assert.equal(canAutoCloseBuildView(false, { ...view, openingUntil: 11 }, success, 10), false);
  assert.equal(canAutoCloseBuildView(false, { ...view, openingUntil: 0 }, success, 0), true);
  assert.equal(canAutoCloseBuildView(false, { ...view, openingUntil: Number.NaN }, success, 10), false);
});

test("findExecutable rejects relative, directory and whitespace configurations", () => {
  const dir = tempDir("pi-sigma-job-exec-");
  for (const configured of ["tmux", "./tmux", "   ", join(dir, "missing"), dir]) {
    assert.throws(() => findExecutable("tmux", configured), /executable absolute path/, configured);
  }

  const file = join(dir, "fixture-tool");
  writeFileSync(file, "");
  chmodSync(file, 0o700);
  assert.equal(findExecutable("fixture-tool", file), realpathSync(file));

  const previous = process.env.PATH;
  try {
    process.env.PATH = "";
    assert.throws(() => findExecutable("definitely-missing-sigma-binary"), /was not found on PATH/);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

// ───────────────────────────────────────────────────────── subscriptions ──

test("subscription handoff requires reload and exact owner, and is consumed once", () => {
  const kind = "job" as const;
  const ownerA: BuildOwner = { sessionId: "a", sessionFile: "/tmp/a.jsonl" };
  const ownerB: BuildOwner = { sessionId: "a", sessionFile: "/tmp/b.jsonl" };
  const ownerC: BuildOwner = { sessionId: "b", sessionFile: "/tmp/a.jsonl" };
  const cleanup = () => openSubscriptions(kind, undefined, false);
  cleanup();

  assert.equal(sameOwner(ownerA, { ...ownerA }), true);
  assert.equal(sameOwner(ownerA, ownerB), false);
  assert.equal(sameOwner(ownerA, ownerC), false);

  const state: JobSubscriptions = {
    owner: ownerA,
    generation: 3,
    eligible: true,
    watching: new Map([["task-id", { generation: 2, continueAfter: true }]]),
    pending: new Map(),
  };
  saveForReload(kind, state);
  const resumed = openSubscriptions(kind, ownerA, true);
  assert.equal(resumed, state, "a matching reload keeps the same handoff object");
  assert.equal(openSubscriptions(kind, ownerA, true)?.generation, 0, "the handoff is consumed on first open");

  saveForReload(kind, state);
  const notReload = openSubscriptions(kind, ownerA, false);
  assert.notEqual(notReload, state);
  assert.equal(notReload?.generation, 0);
  assert.equal(openSubscriptions(kind, ownerA, true)?.generation, 0, "a non-reload never reuses the handoff");

  saveForReload(kind, state);
  assert.equal(openSubscriptions(kind, undefined, true), undefined);
  assert.equal(openSubscriptions(kind, ownerA, true)?.generation, 0, "an unavailable owner consumes the handoff");

  saveForReload(kind, state);
  const mismatch = openSubscriptions(kind, ownerB, true);
  assert.notEqual(mismatch, state);
  assert.equal(mismatch?.generation, 0);

  const pendingOnly: JobSubscriptions = {
    owner: ownerA,
    generation: 4,
    eligible: true,
    watching: new Map(),
    pending: new Map([["task-id", { id: "task-id" } as never]]),
  };
  saveForReload(kind, pendingOnly);
  assert.equal(openSubscriptions(kind, ownerA, true), pendingOnly, "pending-only state is still handed off");

  saveForReload(kind, { owner: ownerA, generation: 5, eligible: false, watching: new Map(), pending: new Map() });
  assert.equal(openSubscriptions(kind, ownerA, true)?.generation, 0, "empty state creates no handoff");
  cleanup();
});

// ────────────────────────────────────────────────────────────── extension ──

test("buildOwner requires both a session file and a session id", () => {
  const dir = tempDir("pi-sigma-job-owner-");
  const file = join(dir, "session.jsonl");
  const ctx = (sessionFile: unknown, sessionId: unknown) => ({
    sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => sessionId },
  }) as unknown as ExtensionContext;
  assert.equal(buildOwner(ctx(undefined, "session")), undefined);
  assert.equal(buildOwner(ctx("", "session")), undefined);
  assert.equal(buildOwner(ctx(file, "")), undefined);
  assert.equal(buildOwner(ctx(file, undefined)), undefined);
  assert.deepEqual(buildOwner(ctx(file, "session")), { sessionId: "session", sessionFile: resolve(file) });
});

test("formatBuild handles missing results, duration edges and log confidence", () => {
  const base: BuildStatus = {
    id: "job-id", title: "title", cwd: "/work", deadlineAt: 1, state: "submitted", logPath: "/logs/run.log",
  };
  const submitted = formatBuild(base, "job").split("\n");
  assert.equal(submitted[0], "Task job-id · submitted · title");
  assert.ok(submitted.includes("Log: /logs/run.log"));
  assert.equal(submitted.some((line) => line.startsWith("Exit:") || line.startsWith("Duration:")), false);
  assert.ok(formatBuild({ ...base, note: "deadline note", viewNote: "cleanup note" }, "job").includes("cleanup note"));
  assert.ok(formatBuild({ ...base, note: "deadline note" }, "build").includes("deadline note"));

  const withResult = (result: Partial<BuildResult>, state: BuildStatus["state"] = "succeeded") => formatBuild({
    ...base,
    state,
    result: { outcome: "succeeded", finishedAt: 10, exitCode: 0, signal: null, logSaved: true, ...result } as BuildResult,
  }, "job").split("\n");

  assert.ok(withResult({ startedAt: 10, finishedAt: 10 }).includes("Duration: 0.0s"));
  assert.ok(withResult({ startedAt: 10, finishedAt: 9 }).includes("Duration: 0.0s"), "negative duration clamps to zero");
  assert.ok(withResult({ startedAt: 10, finishedAt: 110 }).includes("Duration: 0.1s"));
  assert.ok(withResult({ startedAt: 10, finishedAt: 1_244 }).includes("Duration: 1.2s"));
  assert.equal(withResult({}).some((line) => line.startsWith("Duration:")), false, "a missing start omits duration");
  assert.equal(withResult({ startedAt: 10, finishedAt: Number.NaN }).some((line) => line.startsWith("Duration:")), false);

  assert.ok(withResult({ startedAt: 10, exitCode: 0, signal: "SIGTERM" }).includes("Exit: 0 · SIGTERM"));
  assert.ok(withResult({ startedAt: 10, exitCode: null }).includes("Exit: not recorded"));
  assert.ok(withResult({ startedAt: 10, logSaved: false }).includes("Log (not confirmed saved): /logs/run.log"));
  const saved = withResult({ startedAt: 10, logSaved: true, note: "result note" }, "failed");
  assert.ok(saved.includes("result note"));
  assert.ok(saved.includes("Log: /logs/run.log"));
  assert.equal(saved.includes("not confirmed saved"), false);
  const bothNotes = formatBuild({
    ...base, state: "failed", note: "status note", result: { ...success, note: "result note" },
  }, "job").split("\n");
  assert.ok(bothNotes.includes("result note"));
  assert.equal(bothNotes.includes("status note"), false, "a recorded result note wins over the status note");
});
