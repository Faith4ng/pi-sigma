import { resolve } from "node:path";
import { RESULT_CUSTOM_TYPE } from "./report-card.ts";

export function reportRoundKey(taskId: string, reviveCount: number = 0): string {
  return `${taskId}:${reviveCount}`;
}

/**
 * A persisted result card is the delivery receipt; sendMessage returning void
 * is not one. Read all session entries (including compacted/old branches):
 * delivery is once per parent session, not once per visible context branch.
 * The owner check prevents a fork's copied cards from claiming its deliveries.
 * Legacy cards already contain these details, even without a report envelope.
 */
export function deliveredReportRounds(entries: readonly unknown[], parentSessionPath: string): Set<string> {
  const delivered = new Set<string>();
  const parent = resolve(parentSessionPath);
  for (const value of entries) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    if (entry.type !== "custom_message" || entry.customType !== RESULT_CUSTOM_TYPE) continue;
    if (!entry.details || typeof entry.details !== "object" || Array.isArray(entry.details)) continue;
    const details = entry.details as Record<string, unknown>;
    if (typeof details.taskId !== "string" || !details.taskId.trim()) continue;
    if (typeof details.parentSessionPath !== "string" || !details.parentSessionPath.trim()
      || resolve(details.parentSessionPath) !== parent) continue;
    const round = details.reviveCount === undefined ? 0 : details.reviveCount;
    if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0) continue;
    delivered.add(reportRoundKey(details.taskId, round));
  }
  return delivered;
}
