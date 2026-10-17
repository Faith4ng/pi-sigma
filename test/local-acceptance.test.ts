import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "./temp-dir.ts";

const source = readFileSync(new URL("../scripts/probe-local-acceptance.ts", import.meta.url), "utf8");
const fixture = readFileSync(new URL("../scripts/fixtures/acceptance-dialogs.ts", import.meta.url), "utf8");
const parent = readFileSync(new URL("../scripts/fixtures/acceptance-parent.ts", import.meta.url), "utf8");
const roles = readFileSync(new URL("../scripts/acceptance-role-ui.ts", import.meta.url), "utf8");
const selfReports = readFileSync(new URL("../scripts/acceptance-self-report.ts", import.meta.url), "utf8");
const fallback = readFileSync(new URL("../scripts/acceptance-fallback.ts", import.meta.url), "utf8");
const guards = readFileSync(new URL("../scripts/acceptance-guards.ts", import.meta.url), "utf8");

test("real acceptance keeps model config private and uses only a loopback fixture", () => {
  assert.match(source, /http:\/\/127\.0\.0\.1:/);
  assert.match(source, /PI_CODING_AGENT_DIR=.*shellQuote\(agentDir\)/);
  assert.match(source, /process\.env\.PI_SIGMA_TMP_ROOT = join\(root, "claims"\)/);
  assert.match(source, /export PI_SIGMA_TMP_ROOT=/);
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

test("real role axis acceptance proves persisted values and single-role clearing, not just a settings title", () => {
  assert.match(roles, /THINKING_EFFORT_LEVELS/);
  assert.match(roles, /independent\.roles\.librarian\.model, undefined/);
  assert.match(roles, /cleared\.roles\.explorer, undefined/);
  assert.match(roles, /JSON\.parse\(file\(\)!\)\.roles\.explorer/);
  assert.match(roles, /Concurrent children/);
  assert.match(source, /exerciseRoleAxes\(/);
});

test("real live acceptance uses production rendering and explicitly labels its display-only record fixture", () => {
  assert.match(parent, /new SigmaLiveViewer\(/);
  assert.match(parent, /SIMULATED: one terminal manager record/);
  assert.match(source, /3 \* 1024 \* 1024/);
  assert.match(source, /limited to the last 2 MiB/);
  assert.match(source, /SIGMA-LIVE-LATEST/);
  assert.match(source, /phase === "live_closed"/);
});

test("real self-report acceptance covers all roles, tool-free freshness, durable raw artifacts and restored harvest", () => {
  assert.match(selfReports, /for \(const role of ROLES\)/);
  assert.match(source, /tool\.function\?\.name === "self_report"/);
  assert.match(selfReports, /previous turn's declaration cannot leak/);
  assert.match(selfReports, /readFileSync\(originalArtifact!/);
  assert.match(selfReports, /new TaskManager\(managerOptions\)/);
  assert.match(selfReports, /restored\.harvest\(ids\)/);
  assert.match(source, /if \(surfacesClosed\) for \(const scratch of completedScratchRoots\)/);
});

test("real fallback acceptance observes an actual write, real provider rejection and unchanged side effect in a fresh sibling", () => {
  assert.match(source, /res\.writeHead\(429/);
  assert.match(source, /name: "write"/);
  assert.match(fallback, /readFileSync\(join\(root, "side-effect\.txt"\)/);
  assert.match(fallback, /attempts\[0\]\.sessionId, result\?\.task\.attempts\[1\]\.sessionId/);
  assert.match(fallback, /modelAdvances\?\.\[0\]\.class, "quota"/);
  assert.match(fallback, /progress and side effects remain unknown/);
  assert.doesNotMatch(fallback, /__testOnly|runChild:/);
});

test("real guard acceptance checks actual tool response text and never blesses broad searches or exposes its dummy secret", () => {
  assert.match(source, /name: "grep", args: \{ path: guardWorkspace, pattern: "GUARD-PUBLIC-EVIDENCE" \}/);
  assert.match(source, /glob: "public-evidence\.txt"/);
  assert.match(guards, /observed\.broad, \/glob/);
  assert.match(guards, /doesNotMatch\(JSON\.stringify\(observed\)/);
  assert.match(guards, /allowedWriteRoots: \[\]/);
  assert.doesNotMatch(guards, /__testOnly|runChild:/);
});
