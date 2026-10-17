import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../scripts/probe-reclaim-acceptance.ts", import.meta.url), "utf8");
test("real reclamation acceptance isolates claims and creates only private workspaces without model calls", () => {
  assert.match(source, /PI_SIGMA_TMP_ROOT = join\(root, "claims"\)/);
  assert.match(source, /"--no-focus"/);
  assert.match(source, /workspace\.tabs\.record\(created\.tab\.tab_id, created\.pane\.pane_id\)/);
  assert.doesNotMatch(source, /runPaneChild|startAgent|\.prompt\(|__testOnly/);
});
test("real reclamation acceptance obtains claims from a real separate process and checks cross-workspace preservation", () => {
  assert.match(source, /owner = spawn\(process\.execPath/);
  assert.match(source, /claimTab\(tab\.tab\.tab_id/);
  assert.match(source, /assert\.equal\(readTabClaim\(live\.tab\.tab_id\)\?\.pid, owner\.pid\)/);
  assert.match(source, /await stopOwner\(\)/);
  assert.match(source, /assert\.ok\(readTabClaim\(remote\.tab\.tab_id\), "a stale claim/);
  assert.match(source, /workspace_not_found/);
});
