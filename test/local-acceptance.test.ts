import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "./temp-dir.ts";

const source = readFileSync(new URL("../scripts/probe-local-acceptance.ts", import.meta.url), "utf8");
const fixture = readFileSync(new URL("../scripts/fixtures/acceptance-dialogs.ts", import.meta.url), "utf8");
const parent = readFileSync(new URL("../scripts/fixtures/acceptance-parent.ts", import.meta.url), "utf8");

test("real acceptance keeps model config private and uses only a loopback fixture", () => {
  assert.match(source, /http:\/\/127\.0\.0\.1:/);
  assert.match(source, /PI_CODING_AGENT_DIR=.*shellQuote\(agentDir\)/);
  assert.match(source, /requests\.length, 2/);
  assert.match(source, /resumed\.sessionPath, result\.sessionPath/);
  assert.doesNotMatch(source, /__testOnly|process\.kill|\.quit\(/);
});

test("real widget acceptance separates shell readiness from TUI launch and verifies cancellation", () => {
  assert.match(source, /runInPaneUntil\(dialog\.pane\.pane_id, "true"\)/);
  assert.match(source, /runInPaneAsync\(dialog\.pane\.pane_id, paneRunCommand\(args, wrapper\)\)/);
  assert.doesNotMatch(source, /runInPaneUntil\([^\n]*paneRunCommand/);
  assert.match(source, /answer\.result, kind === "confirm" \? false/);
  assert.match(fixture, /matchesKey\(data, "escape"\)/);
});

test("real reconnect acceptance cuts only its own relay sockets and bounds the recovery wait", () => {
  assert.match(source, /for \(const socket of connections\) socket\.destroy\(\)/);
  assert.match(source, /socket recovery timed out/);
  assert.doesNotMatch(source, /["'](?:restart|shutdown)["']|startsWith\("σ"\)/);
  assert.match(source, /remaining\.length === 0/);
  assert.match(source, /tabs\.record\(created\.tab\.tab_id, created\.root_pane\.pane_id\)/);
});

test("parent acceptance uses the production role command and replacement-session SDK contexts", () => {
  assert.match(parent, /registerRoleSettingsCommand\(pi\)/);
  assert.match(parent, /readSessionRoleOverrides\(ctx\.sessionManager\)/);
  assert.equal(parent.match(/withSession: async \(next\)/g)?.length, 3);
  assert.doesNotMatch(parent, /__testOnly|registerProvider|registerNativeProvider/);
  assert.match(source, /reloaded\.sessionId, original\.sessionId/);
  assert.match(source, /forked\.roles, \{\}/);
  assert.match(source, /global config/);
});

test("real cancellation acceptance waits for teardown and guards against sibling and provider restarts", () => {
  assert.match(source, /new TaskManager\(/);
  assert.match(source, /const terminal = manager\.awaitTerminal/);
  assert.ok(source.indexOf("const terminal = manager.awaitTerminal") < source.indexOf("await manager.cancel(cancelledTaskId"));
  assert.match(source, /attempts\[0\]\?\.status, "cancelled"/);
  assert.match(source, /requests\.length, 4/);
  assert.match(source, /attempts\.every\(\(attempt\) => attempt\.finishedAt\)/);
});
