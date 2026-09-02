/**
 * Cross-process ownership claims for sigma child tabs (DESIGN-v2 §15 D20a).
 *
 * A finished child tab is *retained* on purpose so the human can read or steer
/// it, and that retention timer lives in one parent process. A sweep run by a
 * different process used to call "the agent exited, so this is garbage" and
 * destroyed other parents' retained tabs — which then made those parents fire
 * post-mortem herdr calls whose error JSON reached the user's terminal.
 *
 * So ownership is now written down where any process can read it: a claim file
 * names the owning pid and an expiry. A tab with no claim is *unknown*, and
 * unknown is never garbage.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kill } from "node:process";

export interface TabClaim {
  pid: number;
  tabId: string;
  paneId?: string;
  label?: string;
  claimedAt: string;
  expiresAt: string;
}

const DEFAULT_TTL_MS = 60 * 60_000; // well past any retention window we use

export function tabClaimsDir(base = tmpdir()): string {
  return join(base, "pi-sigma", "tab-claims");
}

function claimPath(tabId: string, dir = tabClaimsDir()): string {
  const safe = tabId.replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(dir, `${safe}.json`);
}

function writeClaim(claim: TabClaim, dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(claimPath(claim.tabId, dir), JSON.stringify(claim), "utf8");
}

/** Take (or refresh) ownership of a child tab for this process. */
export interface ClaimOptions {
  paneId?: string;
  label?: string;
  ttlMs?: number;
  /** Test seam: redirect the whole claim store. */
  dir?: string;
}

export function claimTab(tabId: string, extra: ClaimOptions = {}): TabClaim {
  const dir = extra.dir ?? tabClaimsDir();
  const now = Date.now();
  const claim: TabClaim = {
    pid: process.pid,
    tabId,
    paneId: extra.paneId,
    label: extra.label,
    claimedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (extra.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
  };
  writeClaim(claim, dir);
  return claim;
}

export function releaseTabClaim(tabId: string, dir?: string): void {
  try {
    unlinkSync(claimPath(tabId, dir ?? tabClaimsDir()));
  } catch {
    /* never claimed, or already gone */
  }
}

export function readTabClaim(tabId: string, dir?: string): TabClaim | undefined {
  try {
    const parsed = JSON.parse(readFileSync(claimPath(tabId, dir ?? tabClaimsDir()), "utf8")) as TabClaim;
    return parsed && parsed.tabId ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    kill(pid, 0); // signal 0 = existence check, no actual delivery
    return true;
  } catch (error: any) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === "EPERM";
  }
}

export type ClaimVerdict = "mine" | "owned-live" | "stale" | "expired" | "unclaimed";

/**
 * Can a sweep touch this tab?
 *   mine        → this process owns it (the sweep may clean its own garbage)
 *   owned-live  → another live process owns it → NEVER touch (D20a)
 *   stale       → the owner died → orphan, safe to reclaim
 *   expired     → the claim outlived its owner's stated interest → reclaimable
 *   unclaimed   → unknown ownership → leave it alone (conservative default)
 */
export function classifyClaim(claim: TabClaim | undefined, now = Date.now()): ClaimVerdict {
  if (!claim) return "unclaimed";
  if (claim.pid === process.pid) return "mine";
  if (!pidAlive(claim.pid)) return "stale";
  if (Date.parse(claim.expiresAt) <= now) return "expired";
  return "owned-live";
}
