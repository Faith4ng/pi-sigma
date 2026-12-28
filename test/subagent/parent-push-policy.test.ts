import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ParentPushPolicy, PARENT_STOP_CUSTOM_TYPE, parentStoppedFromSession } from "../../runtime/modules/subagent/parent-push-policy.ts";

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
  const source = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");
  assert.equal((source.match(/pushPolicy\.deliveryOptions\(/g) ?? []).length, 3);
  assert.match(source, /event\.messageType === "user"\)\s*\{\s*if \(pushPolicy\.startUserTurn/);
  assert.match(source, /event\.message\.stopReason === "aborted"\)\s*\{\s*if \(pushPolicy\.stopParent/);
  assert.match(source, /event\.aborted\)\s*\{\s*if \(pushPolicy\.stopParent/);
  assert.doesNotMatch(source, /triggerTurn:\s*true/);
});

test("a fresh process restores abort from persisted native messages or an explicit stop marker", () => {
  const user = { type: "message", message: { role: "user" } };
  const abort = { type: "message", message: { role: "assistant", stopReason: "aborted" } };
  const result = { type: "custom_message", customType: "pi-sigma-result" };
  const marker = (stopped: boolean, ownerSessionId = "parent") => ({
    type: "custom", customType: PARENT_STOP_CUSTOM_TYPE, data: { version: 1, ownerSessionId, stopped },
  });
  const restore = (entries: unknown[]) => parentStoppedFromSession({ getSessionId: () => "parent", getEntries: () => entries });
  assert.equal(restore([user, abort, result]), true);
  assert.equal(restore([user, marker(true), result]), true, "an abort without a new assistant message is durable too");
  assert.equal(restore([abort, user]), false, "only a new native user turn rearms");
  assert.equal(restore([marker(true), marker(false)]), false);
  assert.equal(restore([marker(true, "fork-source")]), false, "a fork does not inherit another session's stop marker");
  assert.equal(restore([]), false);
});

test("invalid stop markers and unavailable ownership fail toward not restarting work", () => {
  for (const data of [null, {}, { version: 99, ownerSessionId: "parent", stopped: false }, { version: 1, ownerSessionId: "parent", stopped: "false" }]) {
    assert.equal(parentStoppedFromSession({ getSessionId: () => "parent", getEntries: () => [{ type: "custom", customType: PARENT_STOP_CUSTOM_TYPE, data }] }), true);
  }
  assert.equal(parentStoppedFromSession({ getSessionId: () => "", getEntries: () => [] }), true);
  assert.equal(parentStoppedFromSession({ getSessionId: () => "parent", getEntries: () => { throw new Error("unavailable"); } }), true);
});
