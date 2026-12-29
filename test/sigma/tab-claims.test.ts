import assert from "node:assert/strict";
import { tempDir, test } from "../temp-dir.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimTab, classifyClaim, pruneTabClaims, readTabClaim, releaseTabClaim } from "../../runtime/sigma/tab-claims.ts";

const livePid = process.ppid;
const claim = (over: Record<string, unknown> = {}) => ({ pid: livePid, tabId: "wA:t1", expiresAt: new Date(Date.now() + 9e9).toISOString(), claimedAt: new Date().toISOString(), ...over }) as never;

test("a claim round-trips through its own directory", () => {
  const dir = tempDir("sigma-claims-");
  const written = claimTab("wA:t7", { paneId: "wA:p7", label: "\u03c3 explorer·abcd", ttlMs: 5_000, dir });
  assert.deepEqual(readTabClaim("wA:t7", dir), written);
  releaseTabClaim("wA:t7", dir);
  assert.equal(readTabClaim("wA:t7", dir), undefined);
});

test("only the owner or a dead owner makes a tab reclaimable", () => {
  assert.equal(classifyClaim(claim({ pid: process.pid })), "mine");
  assert.equal(classifyClaim(claim({ pid: livePid })), "owned-live");
  assert.equal(classifyClaim(claim({ pid: 999_999 })), "stale");
  assert.equal(classifyClaim(claim({ pid: livePid, expiresAt: new Date(Date.now() - 1).toISOString() })), "expired");
  assert.equal(classifyClaim(undefined), "unclaimed");
});

test("the parent process is live on both Unix and Windows", () => {
  assert.equal(classifyClaim(claim({ pid: livePid })), "owned-live");
  if (process.platform === "linux" && process.pid !== 1) assert.equal(classifyClaim(claim({ pid: 1 })), "owned-live");
});

// ── pruneTabClaims: self-healing the vanished-tab claim leak ───────────────

const claimFile = (dir: string, tabId: string) => join(dir, `${tabId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);

function plant(dir: string, tabId: string, body: Record<string, unknown>): void {
  writeFileSync(claimFile(dir, tabId), JSON.stringify(body), "utf8");
}

const future = () => new Date(Date.now() + 600_000).toISOString();
const past = () => new Date(Date.now() - 1).toISOString();

test("pruneTabClaims drops stale/expired claims of tabs herdr no longer has", () => {
  const dir = tempDir("sigma-claims-");
  // pid 999_999: certainly dead (same convention as classifyClaim tests above).
  plant(dir, "wA:tStaleGone", { pid: 999_999, tabId: "wA:tStaleGone", claimedAt: past(), expiresAt: future() });
  plant(dir, "wA:tExpiredGone", { pid: livePid, tabId: "wA:tExpiredGone", claimedAt: past(), expiresAt: past() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }).sort(), ["wA:tExpiredGone", "wA:tStaleGone"]);
  assert.equal(readTabClaim("wA:tStaleGone", dir), undefined);
  assert.equal(readTabClaim("wA:tExpiredGone", dir), undefined);
});

test("pruneTabClaims never touches a live parent's retention window (D20a)", () => {
  const dir = tempDir("sigma-claims-");
  // Tab gone, but another *live* pid still owns the claim → keep it: herdr
  // state and cross-process fence are separate facts.
  plant(dir, "wA:tLiveGone", { pid: livePid, tabId: "wA:tLiveGone", claimedAt: past(), expiresAt: future() });
  // Tab gone, but this very process owns it → keep it (release is ours to do).
  plant(dir, "wA:tMineGone", { pid: process.pid, tabId: "wA:tMineGone", claimedAt: past(), expiresAt: future() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }), []);
  assert.notEqual(readTabClaim("wA:tLiveGone", dir), undefined);
  assert.notEqual(readTabClaim("wA:tMineGone", dir), undefined);
});

test("pruneTabClaims leaves claims of tabs that still exist", () => {
  const dir = tempDir("sigma-claims-");
  // Even an *expired* claim of a present tab is the sweep loop's business
  // (agent-liveness checks decide it), never the prune pass's.
  plant(dir, "wA:tAlive", { pid: livePid, tabId: "wA:tAlive", claimedAt: past(), expiresAt: past() });
  assert.deepEqual(pruneTabClaims(new Set(["wA:tAlive"]), { dir }), []);
  assert.notEqual(readTabClaim("wA:tAlive", dir), undefined);
});

test("pruneTabClaims survives corrupt files and a missing directory", () => {
  const dir = tempDir("sigma-claims-");
  writeFileSync(join(dir, "broken.json"), "{not json", "utf8");
  plant(dir, "wA:tOk", { pid: 999_999, tabId: "wA:tOk", claimedAt: past(), expiresAt: future() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }), ["wA:tOk"], "one bad file must not stop the pass");
  assert.equal(readTabClaim("wA:tOk", dir), undefined);
  assert.deepEqual(pruneTabClaims(new Set(), { dir: join(dir, "does-not-exist") }), []);
});
