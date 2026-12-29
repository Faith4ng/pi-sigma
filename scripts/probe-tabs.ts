import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Herdr } from "../runtime/sigma/herdr.ts";
import { safeTempRoot } from "../runtime/sigma/path-policy.ts";
import { readTabClaim, releaseTabClaim } from "../runtime/sigma/tab-claims.ts";

/** Standalone Linux probes keep their ledgers, scratch and prompt files
 * together. Existing Herdr claim and writer fences must remain visible. */
export function createProbeRoot(prefix: "sigma-pane-probe-" | "sigma-resume-"): string {
  const parent = safeTempRoot();
  const root = mkdtempSync(join(parent, prefix));
  process.env.PI_SIGMA_TMP_ROOT ||= parent;
  process.env.TMPDIR = root;
  return root;
}

/** Compare parsed turns with the raw receipt in these short, synthetic transcripts. */
export function userMessagesOf(sessionPath: string | undefined) {
  if (!sessionPath || !existsSync(sessionPath)) return { parsed: -1, raw: -1 };
  const text = readFileSync(sessionPath, "utf8");
  let parsed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry?.type === "message" && entry.message?.role === "user") parsed++;
  }
  return { parsed, raw: (text.match(/"role"\s*:\s*"user"/g) ?? []).length };
}

/** Probe cleanup needs creation evidence, never a display-label prefix. */
export class ProbeTabs {
  private readonly tabs = new Map<string, string>();
  private readonly startedAt = Date.now();
  private readonly herdr: Herdr;
  constructor(herdr: Herdr) { this.herdr = herdr; }

  record(tabId: string, paneId: string): void {
    this.tabs.set(tabId, paneId);
  }

  async capture(): Promise<void> {
    for (const tab of await this.herdr.listAllTabsAsync()) {
      const claim = readTabClaim(tab.tab_id);
      // The runner records the exact created id before launching pi. Only
      // records made by this probe process during this run constitute evidence.
      if (claim?.pid === process.pid && Date.parse(claim.claimedAt) >= this.startedAt && claim.paneId) {
        this.record(tab.tab_id, claim.paneId);
      }
    }
  }

  async cleanup(): Promise<void> {
    const errors: unknown[] = [];
    try { await this.capture(); } catch (error) { errors.push(error); }
    for (const [tabId, paneId] of this.tabs) {
      try {
        this.herdr.adopt(paneId, tabId);
        await this.herdr.closeTabAsync(tabId);
        releaseTabClaim(tabId);
        this.tabs.delete(tabId);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "probe could not reclaim its own tabs");
  }
}
