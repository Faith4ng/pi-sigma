import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Source-only presentation checks: no runtime imports, real sessions or herdr.
const main = readFileSync(new URL("../../runtime/modules/subagent/extension.ts", import.meta.url), "utf8");
const manager = readFileSync(new URL("../../runtime/modules/subagent/task-manager.ts", import.meta.url), "utf8");
const ui = readFileSync(new URL("../../runtime/sigma/sigma-ui.ts", import.meta.url), "utf8");
const message = main.slice(main.indexOf('name: "subagent_message"'), main.indexOf('name: "subagent_interrupt"'));
const interrupt = main.slice(main.indexOf('name: "subagent_interrupt"'), main.indexOf('pi.registerCommand("board"'));
const caveat = "Record visibility does not confirm the model processed it.";

test("follow-up responses distinguish sent from observed, preserving warning/error priority", () => {
  assert.match(message, /delivery\.ackedAt\s*\? `observed in child transcript at \$\{delivery\.ackedAt\}`\s*:\s*`not yet observed in child transcript:/);
  assert.ok(message.includes('delivery.warning ?? delivery.error ?? "no transcript observation timestamp"'));
  assert.ok(message.includes('delivery.queued\n              ? `Pi Sigma follow-up ${delivery.followUpId} sent to attempt ${delivery.deliveredToAttempt}'));
  assert.ok(message.includes('Pi Sigma follow-up ${delivery.followUpId} was not queued: ${acknowledgement}'));
  // Both delivery branches, missing runtime, and rejection all carry the caveat.
  assert.equal(message.split(caveat).length - 1, 4);
  assert.doesNotMatch(message, /\b(?:unacknowledged|acknowledged)\b/i);
});

test("interrupt redirects expose transcript observation and retain timeout/rejection details", () => {
  assert.ok(interrupt.includes('outcome.redirect.queued ? "sent" : "not queued"'));
  assert.ok(interrupt.includes('outcome.redirect.ackedAt ? `observed in child transcript at ${outcome.redirect.ackedAt}` : `not yet observed in child transcript:'));
  assert.ok(interrupt.includes('outcome.redirect.warning ?? outcome.redirect.error ?? "no transcript observation timestamp"'));
  assert.ok(interrupt.includes(caveat));
  assert.doesNotMatch(interrupt, /\b(?:unacknowledged|acknowledged)\b/i);
});

test("follow-up presentation makes no affirmative model-processing claim", () => {
  const presentation = (message + interrupt)
    .replaceAll(caveat, "")
    .replaceAll("not confirmation that the model processed it", "")
    .replaceAll("transcript visibility does not confirm model processing", "");
  assert.doesNotMatch(presentation, /\b(?:processed|understood)\b/i);
});

test("manager phases and failure/cancellation reports describe observation only", () => {
  const interruptBody = manager.slice(manager.indexOf("async interrupt("), manager.indexOf("getSessionDir()"));
  assert.ok(interruptBody.includes('delivery.ackedAt ? "observed in child transcript" : delivery.queued ? "sent but not yet observed in child transcript" : "not delivered"'));
  const reports = manager.slice(manager.indexOf("function failureReport("), manager.indexOf("function terminatePid("));
  assert.ok(reports.includes("All recorded parent follow-ups were observed in child transcript, or no follow-up was sent."));
  assert.ok(reports.includes("${unackedFollowUps.length} not yet observed in child transcript"));
  assert.ok(reports.includes("A follow-up not yet observed in child transcript may not have arrived before cancellation."));
  assert.ok(reports.includes(caveat));
  assert.doesNotMatch(interruptBody + reports, /\b(?:unacknowledged|acknowledged)\b/i);
});

test("task labels and reuse settings advertise recommendations, not resume admission", () => {
  const tasks = main.slice(main.indexOf("function appendChildTasks("), main.indexOf("function isUnreconciled("));
  assert.equal(tasks.split("RESUME RECOMMENDED").length - 1, 2);
  assert.doesNotMatch(tasks, /\bREUSABLE\b/);
  assert.ok(tasks.includes("not yet observed in child transcript"));
  const settings = ui.slice(ui.indexOf('key: "limits.reuseSessionsPerRole"'), ui.indexOf('key: "limits.defaultTimeoutSeconds"'));
  assert.ok(settings.includes('zh: "续跑推荐·每角色上限", en: "Resume recommendations per role"'));
  assert.ok(settings.includes("0 hides recommendations, not explicit resume"));
  assert.ok(settings.includes("not an age limit on explicit resume of older sessions"));
  assert.ok(settings.includes("permissions, a preserved session and revive budget still apply"));
});
