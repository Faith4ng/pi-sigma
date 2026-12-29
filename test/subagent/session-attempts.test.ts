import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tempDir, test } from "../temp-dir.ts";
import { attemptLabel, indexSessionAttempts } from "../../runtime/modules/subagent/session-attempts.ts";
import { getCachedSessionForest, loadSessionForest, searchForest } from "../../runtime/modules/subagent/session-index.ts";
import { openSessionPicker, SigmaSessionPicker, type SessionPickerResult } from "../../runtime/modules/subagent/picker.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";

function fixture() {
  const dir = tempDir("sigma-board-retries-");
  const title = "librarian: lookup";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const create = (id: string, parentSession?: string, messages = 0) => {
    const path = join(dir, id + ".jsonl");
    const cwd = parentSession ? join(dir, "worktree") : dir;
    writeFileSync(path, [
      { type: "session", id, timestamp, cwd, parentSession },
      { type: "session_info", timestamp, name: parentSession ? title : id },
      ...Array.from({ length: messages }, () => ({ type: "message", timestamp, message: { role: "user", content: "fixture" } })),
    ].map((item) => JSON.stringify(item)).join("\n") + "\n");
    return path;
  };
  const parent = create("parent");
  const first = create("first", parent);
  const retry = create("retry", parent, 1);
  const other = create("other", parent);
  const task: TaskRecord = {
    taskId: "task", parentCwd: dir, parentSessionPath: parent, role: "librarian", taskTitle: "lookup", prompt: "private prompt",
    status: "completed", createdAt: timestamp, updatedAt: timestamp, timeoutSeconds: 60, authorizedPaths: [],
    childSessionId: "retry", childSessionPath: retry, attemptNumber: 2,
    attempts: [
      { attemptId: "a", sessionId: "first", sessionPath: first, status: "failed", failureKind: "spawn_error", error: "private error" },
      { attemptId: "b", sessionId: "retry", sessionPath: retry, status: "completed" },
    ],
  };
  return { dir, parent, first, retry, other, task };
}

test("board keeps failed and successful attempts distinct in owned, historical, cached and preview rows", async () => {
  const { dir, parent, task } = fixture();
  const history = indexSessionAttempts([task]);
  assert.doesNotMatch(JSON.stringify([...history]), /private/);
  let preview = false;
  const historical = await loadSessionForest([], dir, { directory: dir, currentSessionPath: parent, publish: (partial) => {
    preview = true;
    assert.equal(partial.rows.find((row) => row.id === "first")?.attempt?.status, "failed");
  } }, history);
  assert.equal(preview, true);
  assert.ok(historical.rows.every((row) => !row.managedTask));
  const cached = getCachedSessionForest([], dir, history)!;
  const managed = getCachedSessionForest([task], dir)!;
  for (const forest of [historical, cached, managed]) {
    const first = forest.rows.find((row) => row.id === "first")!;
    const retry = forest.rows.find((row) => row.id === "retry")!;
    assert.equal(first.messageCount, 0);
    assert.equal(attemptLabel(first.attempt), "[1/2 failed · spawn error]");
    assert.equal(attemptLabel(retry.attempt), "[2/2 retry succeeded]");
    assert.equal(forest.rows.find((row) => row.id === "other")?.attempt, undefined, "same name and zero messages are not evidence");
    assert.deepEqual(searchForest(forest, "failed").map((row) => row.id), ["parent", "first"]);
    assert.deepEqual(searchForest(forest, "retry succeeded").map((row) => row.id), ["parent", "retry"]);
    assert.deepEqual(searchForest(forest, "completed").map((row) => row.id), ["parent", "retry"]);
  }
  assert.ok(getCachedSessionForest([], dir)!.rows.every((row) => !row.attempt), "snapshot stores no ledger metadata");
});

test("history checks parent, session path and identity, and a resume reuses the latest outcome", async () => {
  const { dir, task, retry, other } = fixture();
  await loadSessionForest([], dir);
  const match = (...tasks: TaskRecord[]) => getCachedSessionForest([], dir, indexSessionAttempts(tasks))!.rows
    .find((row) => row.id === "retry")?.attempt;
  task.attempts[0]!.error = "the task prompt never reached the child transcript (confirmed within 20s)";
  const previous = getCachedSessionForest([task], dir)!.rows.find((row) => row.id === "first")!;
  assert.equal(attemptLabel(previous.attempt), "[1/2 failed · prompt unconfirmed]");
  assert.equal(match({ ...task, parentSessionPath: other }), undefined);
  assert.equal(match(task, { ...task, taskId: "unrelated" }), undefined);
  task.attempts[1]!.sessionPath = other;
  assert.equal(match(task), undefined);
  task.attempts[1]!.sessionPath = retry;
  task.attempts[1]!.status = "failed";
  task.attempts.push({ attemptId: "c", sessionId: "retry", sessionPath: retry, resumed: true, status: "completed" });
  assert.equal(attemptLabel(match(task)), "[3/3 resume succeeded]");
  task.status = "running";
  task.attempts[2]!.status = "running";
  assert.equal(match(task), undefined, "a different parent cannot assert a live state from disk");
});

test("a copied ID or a replaced file cannot inherit an attempt or live controls by accident", async () => {
  const { dir, parent, task, retry, other } = fixture();
  const replace = (path: string, id: string) => writeFileSync(path,
    JSON.stringify({ type: "session", id, cwd: dir, parentSession: parent, timestamp: task.createdAt }) + "\n");
  replace(other, "retry");
  task.attempts[1]!.sessionPath = undefined;
  const historical = await loadSessionForest([], dir, undefined, indexSessionAttempts([task]));
  assert.ok(historical.rows.filter((row) => row.id === "retry").every((row) => !row.attempt));
  task.attempts[1]!.sessionPath = retry;
  const owned = getCachedSessionForest([task], dir)!;
  assert.equal(owned.rows.find((row) => row.path === retry)?.attempt?.number, 2);
  assert.equal(owned.rows.find((row) => row.path === other)?.managedTask, undefined);
  replace(retry, "different");
  const changed = await loadSessionForest([task], dir);
  assert.equal(changed.rows.find((row) => row.path === retry)?.managedTask, undefined);
});

test("TUI enters the selected failed transcript, and only the actual running retry enters live view", async (t) => {
  const { dir, task, parent, first, retry } = fixture();
  task.status = "running";
  task.attempts[1]!.status = "running";
  const forest = await loadSessionForest([task], dir);
  const results: SessionPickerResult[] = [];
  const picker = new SigmaSessionPicker({
    cwd: dir, currentSessionPath: parent, load: async () => forest,
    rename: async () => {}, deleteGroup: async () => [], done: (value) => results.push(value),
  }, { fg: (_color: string, text: string) => text }, {
    matches: (key: string, action: string) => (key === "\r" && action === "tui.select.confirm")
      || (key === "\x1b[B" && action === "tui.select.down"),
  } as never, { requestRender() {} });
  t.after(() => picker.dispose());
  await nextTurn();
  const screen = () => picker.render(120).join("\n");
  assert.match(screen(), /! \[1\/2 failed · spawn error\] librarian: lookup/);
  assert.match(screen(), /● \[2\/2 retry running\] librarian: lookup/);
  const select = (pattern: RegExp) => {
    for (let n = 0; n < 5 && !pattern.test(screen()); n++) picker.handleInput("\x1b[B");
    assert.match(screen(), pattern);
    picker.handleInput("\r");
  };
  select(/^› .*1\/2 failed/m);
  select(/^› .*2\/2 retry running/m);
  task.attempts[1]!.status = "failed";
  task.status = "retrying";
  picker.handleInput("\r"); // state changed after the last render
  assert.deepEqual(results, [
    { kind: "select", path: first }, { kind: "live", taskId: "task" }, { kind: "select", path: retry },
  ]);
});

test("the fallback picker labels same-name retry rows, survives unavailable history, and switches the exact session", async () => {
  const { dir, first, retry, task } = fixture();
  const switched: string[] = [], warnings: string[] = [];
  let needle = "1/2 failed";
  const ctx = {
    hasUI: false, sessionManager: { getSessionDir: () => dir, usesDefaultSessionDir: () => false },
    ui: {
      select: async (_title: string, labels: string[]) => labels.find((label) => label.includes(needle)),
      notify: (message: string) => warnings.push(message),
    },
    switchSession: async (path: string) => switched.push(path),
  };
  const manager = { list: () => [] };
  const open = (loadHistory: () => TaskRecord[]) => openSessionPicker(ctx as never, manager as never, { loadHistory });
  await open(() => [task]);
  needle = "2/2 retry succeeded";
  await open(() => [task]);
  needle = "parent";
  await open(() => { throw new Error("unreadable"); });
  assert.deepEqual(switched, [first, retry, task.parentSessionPath]);
  assert.equal(warnings.length, 1);
});
