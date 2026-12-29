/**
 * `/live <what the tab actually shows>` must work (U1).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { findTaskById, taskAliasIds } from "../../runtime/modules/subagent/live-policy.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";

const task = (over: Partial<TaskRecord>): TaskRecord =>
  ({ taskId: "1f4d2ae8-bdff-4445-b366-e55a246a9239", childSessionPath: "", attempts: [], ...over } as TaskRecord);

const a = task({
  taskId: "1f4d2ae8-bdff-4445-b366-e55a246a9239",
  childSessionPath: "/home/x/.pi/agent/sessions/--home-oyxl--/2026-09-02T22-35-37-236Z_2aa74822-5071-4ee5-9cbd-7096c139bbba.jsonl",
  attempts: [{ sessionId: "2aa74822-5071-4ee5-9cbd-7096c139bbba" } as never],
});
const b = task({
  taskId: "9b2c0000-0000-0000-0000-000000000000",
  childSessionPath: "/tmp/sessions/2026-09-02T23-00-00-000Z_77777777-1111-2222-3333-444444444444.jsonl",
  attempts: [{ sessionId: "77777777-1111-2222-3333-444444444444" } as never],
});

test("a task answers to the id printed on its own tab", () => {
  // The tab label is `σ explorer·2aa7` — the session id, not the task id.
  assert.equal(findTaskById([a, b], "2aa7")?.taskId, a.taskId);
  assert.equal(findTaskById([a, b], "2aa74822")?.taskId, a.taskId);
  assert.equal(findTaskById([a, b], "7777")?.taskId, b.taskId);
});

test("a native Windows session filename is an alias even with no stored attempt", () => {
  const imported = task({ childSessionPath: "C:\\Users\\me\\saved_sessions\\deadbeef.jsonl" });
  assert.equal(findTaskById([imported], "deadbeef"), imported);
});

test("task ids still win and still resolve", () => {
  assert.equal(findTaskById([a, b], "1f4d2ae8")?.taskId, a.taskId);
  assert.equal(findTaskById([a, b], a.taskId)?.taskId, a.taskId);
  assert.equal(findTaskById([a, b], "")  , undefined);
  assert.equal(findTaskById([a, b], "nope"), undefined);
});

test("an ambiguous alias is refused instead of guessed", () => {
  const twin = task({
    taskId: "ffffffff-0000-0000-0000-000000000000",
    childSessionPath: "/tmp/sessions/2026-09-02T23-00-00-000Z_2aa79999-5071-4ee5-9cbd-7096c139bbba.jsonl",
    attempts: [{ sessionId: "2aa79999-5071-4ee5-9cbd-7096c139bbba" } as never],
  });
  // Both `a` and `twin` start with `2aa7` → no guess.
  assert.equal(findTaskById([a, twin], "2aa7"), undefined);
  // The longer prefix disambiguates.
  assert.equal(findTaskById([a, twin], "2aa74822")?.taskId, a.taskId);
});

test("aliases survive a missing transcript path", () => {
  const bare = task({ taskId: "abcd0000-0000-0000-0000-000000000000" });
  assert.deepEqual(taskAliasIds(bare), ["abcd0000-0000-0000-0000-000000000000"]);
  assert.equal(findTaskById([bare], "abcd")?.taskId, bare.taskId);
});
