import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ParentPushPolicy } from "../runtime/parent-push-policy.ts";

test("a parent abort suppresses every later background wakeup until a new user turn", () => {
  const policy = new ParentPushPolicy();
  assert.equal(policy.canTriggerTurn("parent", "child", "result"), true);
  policy.stopParent("parent");
  for (const kind of ["result", "failed", "stalled", "interrupted", "cancelled"] as const) {
    assert.equal(policy.canTriggerTurn("parent", "child", kind), false, kind);
  }
  assert.equal(policy.canTriggerTurn("other-parent", "other-child", "result"), true);
  policy.startUserTurn("parent");
  assert.equal(policy.canTriggerTurn("parent", "child", "result"), true);
  assert.equal(policy.canTriggerTurn("parent", "child", "stalled"), true);
});

test("interrupt and cancellation notices never request a replacement model turn", () => {
  const policy = new ParentPushPolicy();
  assert.equal(policy.canTriggerTurn("parent", "child", "interrupted"), false);
  assert.equal(policy.canTriggerTurn("parent", "child", "cancelled"), false);
  policy.interruptChild("child");
  assert.equal(policy.canTriggerTurn("parent", "child", "stalled"), false);
  assert.equal(policy.canTriggerTurn("parent", "other-child", "stalled"), true);
  policy.continueChild("child");
  assert.equal(policy.canTriggerTurn("parent", "child", "stalled"), true);
});

test("an explicitly continued child may return its final report without rearming an aborted parent", () => {
  const policy = new ParentPushPolicy();
  policy.stopParent("parent");
  policy.interruptChild("child");
  policy.continueChild("child");
  assert.equal(policy.canTriggerTurn("parent", "child", "result"), false);
  policy.startUserTurn("parent");
  assert.equal(policy.canTriggerTurn("parent", "child", "result"), true);
});

test("suppressed wakeups still append their notices instead of hiding them until another prompt", () => {
  const policy = new ParentPushPolicy();
  assert.deepEqual(policy.deliveryOptions("parent", "child", "result"), { triggerTurn: true, deliverAs: "steer" });
  policy.stopParent("parent");
  for (const kind of ["result", "failed", "stalled", "interrupted", "cancelled"] as const) {
    assert.deepEqual(policy.deliveryOptions("parent", "child", kind), { triggerTurn: false, deliverAs: "steer" });
  }
});

test("an interrupted child's later wall-timeout failure must not restart unattended work", () => {
  const policy = new ParentPushPolicy();
  assert.equal(policy.canTriggerTurn("parent", "child", "failed"), true);
  policy.interruptChild("child");
  assert.equal(policy.canTriggerTurn("parent", "child", "failed"), false);
  policy.continueChild("child");
  assert.equal(policy.canTriggerTurn("parent", "child", "failed"), true);
});

test("all parent pushes use the stop policy and only a user turn rearms it", () => {
  const source = readFileSync(new URL("../runtime/main.ts", import.meta.url), "utf8");
  assert.equal((source.match(/pushPolicy\.deliveryOptions\(/g) ?? []).length, 3);
  assert.match(source, /event\.messageType === "user"\) pushPolicy\.startUserTurn/);
  assert.match(source, /event\.message\.stopReason === "aborted"\)\s*\{\s*pushPolicy\.stopParent/);
  assert.match(source, /event\.aborted\) pushPolicy\.stopParent/);
  assert.doesNotMatch(source, /triggerTurn:\s*true/);
});
