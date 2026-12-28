/**
 * Unit tests for runtime/modules/subagent/push-notify.ts (P2 item 3): the one-shot desktop
 * notice fired when a push is suppressed by a session switch. The notify
 * callback is injected, so herdr itself is never touched here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SuppressedPushNotifier,
  suppressedPushBody,
  suppressedPushTitle,
  type NotifyFn,
  type SuppressedPushNotice,
} from "../../runtime/modules/subagent/push-notify.ts";

interface RecordedCall {
  title: string;
  body?: string;
  sound?: string;
}

function recorder(): { calls: RecordedCall[]; notify: NotifyFn } {
  const calls: RecordedCall[] = [];
  const notify: NotifyFn = (title, body, sound) => {
    calls.push({ title, body, sound });
  };
  return { calls, notify };
}

const terminal: SuppressedPushNotice = { kind: "terminal", role: "explorer", taskId: "e6f1a2b3-4444-5555-6666-777788889999" };
const stalled: SuppressedPushNotice = { kind: "stalled", role: "fixer", taskId: "e6f1a2b3-4444-5555-6666-777788889999" };

test("the same taskId and kind is notified at most once (dedupe)", () => {
  const { calls, notify } = recorder();
  const notifier = new SuppressedPushNotifier(notify);
  assert.equal(notifier.notifySuppressed(terminal), true);
  assert.equal(notifier.notifySuppressed(terminal), false);
  assert.equal(notifier.notifySuppressed(terminal), false);
  assert.equal(calls.length, 1);
});

test("terminal and stalled are independent kinds: two notices for one taskId", () => {
  const { calls, notify } = recorder();
  const notifier = new SuppressedPushNotifier(notify);
  assert.equal(notifier.notifySuppressed(terminal), true);
  assert.equal(notifier.notifySuppressed(stalled), true);
  assert.equal(notifier.notifySuppressed(terminal), false);
  assert.equal(notifier.notifySuppressed(stalled), false);
  assert.equal(calls.length, 2);
});

test("dedupe is per taskId, not global", () => {
  const { calls, notify } = recorder();
  const notifier = new SuppressedPushNotifier(notify);
  const other: SuppressedPushNotice = { kind: "terminal", role: "explorer", taskId: "aaaaaaaa-1111-2222-3333-444455556666" };
  assert.equal(notifier.notifySuppressed(terminal), true);
  assert.equal(notifier.notifySuppressed(other), true);
  assert.equal(calls.length, 2);
});

test("title carries the role and the first 8 taskId characters; sound is request", () => {
  const { calls, notify } = recorder();
  new SuppressedPushNotifier(notify).notifySuppressed(terminal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, suppressedPushTitle(terminal));
  assert.ok(calls[0].title.includes("explorer"), `title lacks role: ${calls[0].title}`);
  assert.ok(calls[0].title.includes("e6f1a2b3"), `title lacks taskId prefix: ${calls[0].title}`);
  assert.ok(!calls[0].title.includes("e6f1a2b3-4444"), "title must not carry the full taskId");
  assert.equal(calls[0].sound, "request");
});

test("bodies point at the Job Board and subagent_status with the taskId prefix", () => {
  assert.match(suppressedPushBody(terminal), /terminal report/);
  assert.match(suppressedPushBody(terminal), /Job Board/);
  assert.match(suppressedPushBody(terminal), /session switched/);
  assert.match(suppressedPushBody(terminal), /subagent_status/);
  assert.match(suppressedPushBody(terminal), /e6f1a2b3/);
  assert.match(suppressedPushBody(stalled), /stalled observation/);
  assert.match(suppressedPushBody(stalled), /Job Board/);
  assert.match(suppressedPushBody(stalled), /subagent_status/);
});

test("a throwing notify callback never propagates into the push main path", () => {
  let attempts = 0;
  const exploding: NotifyFn = () => {
    attempts += 1;
    throw new Error("herdr unavailable: HERDR_ENV is not 1");
  };
  const notifier = new SuppressedPushNotifier(exploding);
  // Must not throw, even though the callback does.
  assert.equal(notifier.notifySuppressed(terminal), true);
  assert.equal(attempts, 1);
  // And the failed attempt still counts as the one shot for (kind, taskId):
  // a permanently broken herdr must not retry-and-throw forever.
  assert.equal(notifier.notifySuppressed(terminal), false);
  assert.equal(attempts, 1);
});
