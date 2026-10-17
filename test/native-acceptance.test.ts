import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "./temp-dir.ts";

const probe = readFileSync(new URL("../scripts/probe-native-abort.ts", import.meta.url), "utf8");
const fixture = readFileSync(new URL("../scripts/fixtures/acceptance-native.ts", import.meta.url), "utf8");

test("native abort acceptance loads the full production parent with private local provider and claims", () => {
  assert.match(probe, /\.\.\/runtime\/main\.ts/);
  assert.match(probe, /http:\/\/127\.0\.0\.1:/);
  assert.match(probe, /process\.env\.PI_SIGMA_TMP_ROOT = join\(root, "claims"\)/);
  assert.match(probe, /export PI_SIGMA_TMP_ROOT=/);
  assert.match(probe, /tool\.function\?\.name === "subagent"/);
  assert.doesNotMatch(probe + fixture, /__testOnly|herdrFactory|registerProvider|registerNativeProvider/);
});

test("native abort acceptance checks stopped reload state, real attempt status and exactly one terminal delivery", () => {
  assert.match(probe, /reloaded\.stopped, true/);
  assert.match(probe, /record\.attempts\[0\]\.status, "cancelled"/);
  assert.match(probe, /notices\.length, 1/);
  assert.match(probe, /legs\.length, 3/);
  assert.match(probe, /entry\.type === "custom_message"/);
  assert.match(fixture, /parentStoppedFromSession\(ctx\.sessionManager\)/);
  assert.match(fixture, /stopReason === "aborted"/);
});

test("native cleanup requires the private creation claim owner and waits for parent exit before closing descendants", () => {
  assert.match(probe, /claim\.pid === parentPid/);
  assert.match(fixture, /claim\.pid === process\.pid/);
  assert.match(probe, /claim\.paneId\?\.startsWith\(`\$\{workspaceId\}:/);
  assert.ok(probe.indexOf("await until(() => !pidAlive") < probe.indexOf("await tabs?.cleanup()"));
  assert.doesNotMatch(probe + fixture, /label\?\.startsWith|\.quit\(|process\.kill\(/);
  assert.match(probe, /task\.attempts\.every\(\(attempt\) => attempt\.finishedAt\)/);
});
