import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { claimTab, classifyClaim, readTabClaim, releaseTabClaim } from "../runtime/tab-claims.ts";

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
