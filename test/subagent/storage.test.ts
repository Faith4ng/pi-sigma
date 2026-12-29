/**
 * Legacy ledger tolerance: old persisted records must load cleanly even when
 * they carry failure kinds the (removed) rpc backend used to produce.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { tempDir, test } from "../temp-dir.ts";
import { StateStore } from "../../runtime/modules/subagent/storage.ts";
import { SIGMA_VERSION, type TaskRecord } from "../../runtime/modules/subagent/types.ts";

function fixtureStore(t: TestContext, root: string): StateStore {
  const store = new StateStore(root);
  // The hashed ledger lives outside the tempDir-managed workspace.
  t.after(() => rmSync(store.dir, { recursive: true, force: true }));
  return store;
}

function ledgerTask(root: string, taskId: string, attempts: Array<Record<string, unknown>>): TaskRecord {
  const now = "2026-09-01T12:00:00.000Z";
  return {
    taskId,
    parentSessionPath: join(root, "parent.jsonl"),
    parentCwd: root,
    role: "explorer",
    taskTitle: "legacy",
    prompt: "legacy",
    status: "failed",
    createdAt: now,
    finishedAt: now,
    updatedAt: now,
    attemptNumber: attempts.length,
    attempts: attempts as unknown as TaskRecord["attempts"],
    timeoutSeconds: 300,
    authorizedPaths: [],
  };
}

test("Phase 1/1.5 keep ledger version 1 and load records with no liveness fields", (t) => {
  assert.equal(SIGMA_VERSION, 1, "pane and generation liveness are runtime-only and need no schema bump");
  const root = tempDir("pi-sigma-storage-phase1-compat-");
  const store = fixtureStore(t, root);
  mkdirSync(store.dir, { recursive: true });
  const task = ledgerTask(root, "pre-pane-liveness", [
    { attemptId: "a1", sessionId: "s1", status: "failed", retryable: false },
  ]);
  // This is an old-shaped record: no pane signature/timestamp field exists or
  // is required on TaskRecord, and the loader must preserve it as-is.
  writeFileSync(store.path, JSON.stringify({ version: 1, tasks: { [task.taskId]: task } }, null, 2), "utf8");

  const loaded = store.load();
  assert.equal(loaded.version, 1);
  assert.equal(loaded.tasks[task.taskId]?.taskTitle, "legacy");
  assert.equal(Object.hasOwn(loaded.tasks[task.taskId]!, "paneLivenessSignature"), false);
  assert.equal(Object.hasOwn(loaded.tasks[task.taskId]!, "generationHeartbeat"), false);
  assert.equal(Object.hasOwn(loaded.tasks[task.taskId]!, "generating"), false);
});

test("a legacy idle_timeout failure kind is mapped to wall_timeout on load", (t) => {
  const root = tempDir("pi-sigma-storage-legacy-");
  const store = fixtureStore(t, root);
  const task = ledgerTask(root, "legacy-idle", [
    { attemptId: "a1", sessionId: "s1", status: "failed", failureKind: "idle_timeout", exitCode: 124, retryable: false },
  ]);
  store.upsert(task);
  rmSync(store.dir, { recursive: true, force: true });
  mkdirSync(store.dir, { recursive: true });
  // Re-create the ledger with the raw legacy kind, as an old pi-sigma wrote it.
  const state = {
    version: SIGMA_VERSION,
    tasks: { [task.taskId]: ledgerTask(root, task.taskId, [
      { attemptId: "a1", sessionId: "s1", status: "failed", failureKind: "idle_timeout", exitCode: 124, retryable: false },
    ]) },
  };
  writeFileSync(store.path, JSON.stringify(state, null, 2), "utf8");

  const loaded = store.load();
  const restored = loaded.tasks[task.taskId];
  assert.ok(restored, "the legacy record must load");
  assert.equal(restored.attempts[0].failureKind, "wall_timeout");
  assert.equal(restored.attempts[0].exitCode, 124);
});

test("unknown failure kinds are dropped without crashing the load", (t) => {
  const root = tempDir("pi-sigma-storage-unknown-");
  const store = fixtureStore(t, root);
  mkdirSync(store.dir, { recursive: true });
  const state = {
    version: SIGMA_VERSION,
    tasks: {
      unknown: ledgerTask(root, "unknown", [
        { attemptId: "a1", sessionId: "s1", status: "failed", failureKind: "time_travel_exhausted", retryable: false },
      ]),
    },
  };
  writeFileSync(store.path, JSON.stringify(state, null, 2), "utf8");

  const loaded = store.load();
  const restored = loaded.tasks.unknown;
  assert.ok(restored, "the record must load");
  assert.equal(restored.attempts[0].failureKind, undefined);
  assert.equal(restored.attempts[0].error ?? "", "");
});

test("a ledger with no legacy kinds round-trips unchanged", (t) => {
  const root = tempDir("pi-sigma-storage-clean-");
  const store = fixtureStore(t, root);
  const task = ledgerTask(root, "clean", [
    { attemptId: "a1", sessionId: "s1", status: "failed", failureKind: "wall_timeout", exitCode: 124, retryable: false },
  ]);
  store.upsert(task);
  const onDisk = JSON.parse(readFileSync(store.taskPath(task.taskId), "utf8"));
  assert.equal(onDisk.task.attempts[0].failureKind, "wall_timeout");
  assert.equal(store.load().tasks[task.taskId]?.attempts[0].failureKind, "wall_timeout");
});
