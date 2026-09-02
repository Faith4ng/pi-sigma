import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendLiveOutputDelta, mergeTranscriptWithLiveOutput } from "../runtime/live-output.ts";
import { StateStore } from "../runtime/storage.ts";
import type { TaskRecord } from "../runtime/types.ts";

test("streaming text accumulator keeps the latest bounded output", () => {
  const first = appendLiveOutputDelta(undefined, "hello", "2026-08-31T12:00:00.000Z", 5);
  assert.deepEqual(first, {
    text: "hello",
    updatedAt: "2026-08-31T12:00:00.000Z",
    truncated: undefined,
  });

  const second = appendLiveOutputDelta(first, " world", "2026-08-31T12:00:01.000Z", 5);
  assert.deepEqual(second, {
    text: "world",
    updatedAt: "2026-08-31T12:00:01.000Z",
    truncated: true,
  });

  const third = appendLiveOutputDelta(second, "!", "2026-08-31T12:00:02.000Z", 5);
  assert.equal(third.text, "orld!");
  assert.equal(third.truncated, true);
});

test("live viewer appends a marked tail preview without mutating persisted lines", () => {
  const persisted = ["tool-result search: prior result"];
  const merged = mergeTranscriptWithLiveOutput(persisted, {
    text: "abcdef",
    updatedAt: "2026-08-31T12:00:00.000Z",
  }, 5);

  assert.deepEqual(persisted, ["tool-result search: prior result"]);
  assert.deepEqual(merged, [
    "tool-result search: prior result",
    "system [live response · streaming]",
    "system [… earlier streamed text omitted; showing latest output]",
    "child-live bcdef",
  ]);
  assert.deepEqual(mergeTranscriptWithLiveOutput(persisted, undefined), persisted);
});

test("live viewer preserves the accumulator truncation marker", () => {
  const merged = mergeTranscriptWithLiveOutput([], {
    text: "latest",
    updatedAt: "2026-08-31T12:00:00.000Z",
    truncated: true,
  });

  assert.deepEqual(merged, [
    "system [live response · streaming]",
    "system [… earlier streamed text omitted; showing latest output]",
    "child-live latest",
  ]);
});

test("state storage never persists an in-flight live preview", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sigma-live-output-test-"));
  const store = new StateStore(root);
  const now = "2026-08-31T12:00:00.000Z";
  const task = {
    taskId: "live-output-task",
    parentSessionPath: join(root, "parent.jsonl"),
    parentCwd: root,
    role: "explorer",
    taskTitle: "stream test",
    prompt: "stream",
    status: "running",
    createdAt: now,
    updatedAt: now,
    currentPhase: "model responding",
    liveOutput: { text: "sensitive partial text", updatedAt: now },
    attemptNumber: 1,
    attempts: [],
    timeoutSeconds: 300,
    authorizedPaths: [],
  } satisfies TaskRecord;

  try {
    store.upsert(task);
    const onDisk = JSON.parse(readFileSync(store.path, "utf8"));
    assert.equal(onDisk.tasks[task.taskId].liveOutput, undefined);
  } finally {
    rmSync(store.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
