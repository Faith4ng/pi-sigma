/**
 * 3.3 — `/live` gives a `⏸` (waiting-on-a-human) child priority in the chooser.
 *
 * The whole feature is a **stable partition** of the list the chooser already
 * shows; it must not become a second way to select, jump or filter. These
 * tests pin the four properties that make it safe to ship:
 *
 *  1. a task whose authoritative marker is set (`isBlocked`: `blockedSince` on a
 *     child-active attempt) is listed before the rest;
 *  2. `stalled` — silence, not a question — is **not** a wait, and neither is a
 *     message that merely reads like one: no keyword sniffing;
 *  3. the order *within* each group is exactly the caller's order, so the
 *     no-waiting list (and therefore the default selection) is unchanged;
 *  4. selection semantics are untouched: an explicit `taskId` still targets it,
 *     and a lone child still jumps straight in even when a wait exists.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWaitingTasksFirst, resolveLiveJump } from "../../runtime/modules/subagent/live-policy.ts";
import type { TaskRecord } from "../../runtime/modules/subagent/types.ts";

/** The fields the two functions read; everything else is irrelevant here. */
const task = (
  taskId: string,
  status: TaskRecord["status"],
  over: Partial<TaskRecord> = {},
): TaskRecord => ({ taskId, status, updatedAt: "2026-09-02T00:00:00.000Z", ...over } as TaskRecord);

const ids = (tasks: readonly TaskRecord[]) => tasks.map((entry) => entry.taskId);

test("a waiting child is listed before the rest of the chooser", () => {
  const rest = task("rest", "running");
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  assert.deepEqual(ids(orderWaitingTasksFirst([rest, waiting])), ["waiting", "rest"]);
  // Even with the waiting child at the end of a larger list.
  const list = [task("a", "running"), task("b", "starting"), waiting, task("c", "queued")];
  assert.deepEqual(ids(orderWaitingTasksFirst(list)), ["waiting", "a", "b", "c"]);
});

test("stalled silence is not a wait and does not get priority", () => {
  const stalled = task("stalled", "running", {
    stalled: true,
    stalledSinceAt: "2026-09-02T00:00:00.000Z",
    stalledThresholdSeconds: 180,
  });
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  // A stalled child stays in the ordinary group behind the true wait.
  assert.deepEqual(ids(orderWaitingTasksFirst([stalled, waiting])), ["waiting", "stalled"]);
  // And on its own it is not moved at all.
  assert.deepEqual(ids(orderWaitingTasksFirst([stalled])), ["stalled"]);
});

test("a message that merely mentions waiting is not an authoritative marker", () => {
  const loud = task("loud", "running", {
    // Text fields a naive keyword check might trip over — none of them is the
    // marker the runtime publishes from the child's own label.
    currentPhase: "awaiting input",
    taskTitle: "waiting for the human to approve",
  });
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  assert.deepEqual(ids(orderWaitingTasksFirst([loud])), ["loud"]);
  assert.deepEqual(ids(orderWaitingTasksFirst([loud, waiting])), ["waiting", "loud"]);
});

test("a terminal record with stale residue is not a live wait", () => {
  const stale = task("stale", "completed", { blockedSince: Date.now() });
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  assert.deepEqual(ids(orderWaitingTasksFirst([stale, waiting])), ["waiting", "stale"]);
  // On its own the stale residue moves nothing.
  assert.deepEqual(ids(orderWaitingTasksFirst([stale])), ["stale"]);
});

test("the order inside each group is preserved (stable partition)", () => {
  const first = task("first", "running");
  const second = task("second", "running");
  const third = task("third", "running");
  const w1 = task("w1", "running", { blockedSince: Date.now() });
  const w2 = task("w2", "starting", { blockedSince: Date.now() });
  assert.deepEqual(ids(orderWaitingTasksFirst([first, w1, second, w2, third])), ["w1", "w2", "first", "second", "third"]);
});

test("with no waiting child the order is returned unchanged", () => {
  const list = [task("a", "running"), task("b", "completed"), task("c", "queued")];
  assert.deepEqual(ids(orderWaitingTasksFirst(list)), ["a", "b", "c"]);
  // A fresh array, not the caller's, so a caller's list can never be mutated.
  assert.notEqual(orderWaitingTasksFirst(list), list);
  assert.deepEqual(ids(orderWaitingTasksFirst([])), []);
});

test("an explicit taskId still wins, even among waiting and non-waiting children", () => {
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  const other = task("other", "running");
  const picked = resolveLiveJump([waiting, other], "other");
  assert.equal(picked.target?.taskId, "other");
  assert.equal(picked.chooser, false);
  // And it resolves the waiting child by its own id too.
  assert.equal(resolveLiveJump([waiting, other], "waiting").target?.taskId, "waiting");
});

test("a lone child still jumps straight in even when it is waiting", () => {
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  const solo = resolveLiveJump([waiting]);
  assert.equal(solo.target?.taskId, "waiting");
  assert.equal(solo.chooser, false);
});

test("several children still get the chooser; a wait does not bypass it", () => {
  const waiting = task("waiting", "running", { blockedSince: Date.now() });
  const other = task("other", "running");
  const many = resolveLiveJump([waiting, other]);
  assert.equal(many.target, undefined);
  assert.equal(many.chooser, true);
  assert.equal(many.alive.length, 2);
});
