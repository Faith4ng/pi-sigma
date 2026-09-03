/**
 * Legacy ledger tolerance: old persisted records must load cleanly even when
 * they carry failure kinds the (removed) rpc backend used to produce.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StateStore } from "../runtime/storage.ts";
import { SIGMA_VERSION, type TaskRecord } from "../runtime/types.ts";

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

test("a legacy idle_timeout failure kind is mapped to wall_timeout on load", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sigma-storage-legacy-"));
  const store = new StateStore(root);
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

test("unknown failure kinds are dropped without crashing the load", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sigma-storage-unknown-"));
  const store = new StateStore(root);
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

test("a ledger with no legacy kinds round-trips unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sigma-storage-clean-"));
  const store = new StateStore(root);
  const task = ledgerTask(root, "clean", [
    { attemptId: "a1", sessionId: "s1", status: "failed", failureKind: "wall_timeout", exitCode: 124, retryable: false },
  ]);
  store.upsert(task);
  const onDisk = JSON.parse(readFileSync(store.path, "utf8"));
  assert.equal(onDisk.tasks[task.taskId].attempts[0].failureKind, "wall_timeout");
  assert.equal(store.load().tasks[task.taskId]?.attempts[0].failureKind, "wall_timeout");
  rmSync(store.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});
