import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimTab, classifyClaim, pruneTabClaims, readTabClaim, releaseTabClaim } from "../../runtime/sigma/tab-claims.ts";

const dir = join("/tmp", `sigma-claims-${process.pid}`);
const cleanup = () => rmSync(dir, { recursive: true, force: true });
const claim = (over: Record<string, unknown> = {}) => ({ pid: 1, tabId: "wA:t1", expiresAt: new Date(Date.now() + 9e9).toISOString(), claimedAt: new Date().toISOString(), ...over }) as never;

test("a claim round-trips through its own directory", () => {
  cleanup();
  const written = claimTab("wA:t7", { paneId: "wA:p7", label: "\u03c3 explorer·abcd", ttlMs: 5_000, dir });
  assert.deepEqual(readTabClaim("wA:t7", dir), written);
  releaseTabClaim("wA:t7", dir);
  assert.equal(readTabClaim("wA:t7", dir), undefined);
  cleanup();
});

test("only the owner or a dead owner makes a tab reclaimable", () => {
  assert.equal(classifyClaim(claim({ pid: process.pid })), "mine");
  assert.equal(classifyClaim(claim({ pid: 1 })), "owned-live");
  assert.equal(classifyClaim(claim({ pid: 999_999 })), "stale");
  assert.equal(classifyClaim(claim({ pid: 1, expiresAt: new Date(Date.now() - 1).toISOString() })), "expired");
  assert.equal(classifyClaim(undefined), "unclaimed");
});

test("an init process pid is never treated as dead", () => {
  // pid 1 always exists; mistaking it for a corpse is how tabs get destroyed.
  assert.equal(classifyClaim(claim({ pid: 1 })), "owned-live");
});

// ── pruneTabClaims: self-healing the vanished-tab claim leak ───────────────

const claimFile = (tabId: string) => join(dir, `${tabId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);

function plant(tabId: string, body: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(claimFile(tabId), JSON.stringify(body), "utf8");
}

const future = () => new Date(Date.now() + 600_000).toISOString();
const past = () => new Date(Date.now() - 1).toISOString();

test("pruneTabClaims drops stale/expired claims of tabs herdr no longer has", () => {
  cleanup();
  // pid 999_999: certainly dead (same convention as classifyClaim tests above).
  plant("wA:tStaleGone", { pid: 999_999, tabId: "wA:tStaleGone", claimedAt: past(), expiresAt: future() });
  plant("wA:tExpiredGone", { pid: 1, tabId: "wA:tExpiredGone", claimedAt: past(), expiresAt: past() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }).sort(), ["wA:tExpiredGone", "wA:tStaleGone"]);
  assert.equal(readTabClaim("wA:tStaleGone", dir), undefined);
  assert.equal(readTabClaim("wA:tExpiredGone", dir), undefined);
  cleanup();
});

test("pruneTabClaims never touches a live parent's retention window (D20a)", () => {
  cleanup();
  // Tab gone, but another *live* pid still owns the claim → keep it: herdr
  // state and cross-process fence are separate facts.
  plant("wA:tLiveGone", { pid: 1, tabId: "wA:tLiveGone", claimedAt: past(), expiresAt: future() });
  // Tab gone, but this very process owns it → keep it (release is ours to do).
  plant("wA:tMineGone", { pid: process.pid, tabId: "wA:tMineGone", claimedAt: past(), expiresAt: future() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }), []);
  assert.notEqual(readTabClaim("wA:tLiveGone", dir), undefined);
  assert.notEqual(readTabClaim("wA:tMineGone", dir), undefined);
  cleanup();
});

test("pruneTabClaims leaves claims of tabs that still exist", () => {
  cleanup();
  // Even an *expired* claim of a present tab is the sweep loop's business
  // (agent-liveness checks decide it), never the prune pass's.
  plant("wA:tAlive", { pid: 1, tabId: "wA:tAlive", claimedAt: past(), expiresAt: past() });
  assert.deepEqual(pruneTabClaims(new Set(["wA:tAlive"]), { dir }), []);
  assert.notEqual(readTabClaim("wA:tAlive", dir), undefined);
  cleanup();
});

test("pruneTabClaims survives corrupt files and a missing directory", () => {
  cleanup();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.json"), "{not json", "utf8");
  plant("wA:tOk", { pid: 999_999, tabId: "wA:tOk", claimedAt: past(), expiresAt: future() });
  assert.deepEqual(pruneTabClaims(new Set(), { dir }), ["wA:tOk"], "one bad file must not stop the pass");
  assert.equal(readTabClaim("wA:tOk", dir), undefined);
  cleanup();
  assert.deepEqual(pruneTabClaims(new Set(), { dir: join(dir, "does-not-exist") }), []);
});
