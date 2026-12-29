import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TranscriptEntry } from "../../../sigma/transcript-reader.ts";
import { isRecord } from "../../../sigma/values.ts";

export const CHILD_READY_ENTRY = "pi-sigma:child-ready";

/** A resume reuses the transcript, but never the launch identifier. */
export interface ChildLaunch {
  launchId: string;
  sessionId: string;
  taskId: string;
  attemptId: string;
}

export function hasChildReadyEntry(entries: readonly TranscriptEntry[], expected: ChildLaunch): boolean {
  return entries.some(({ type, customType, data }) =>
    type === "custom" && customType === CHILD_READY_ENTRY && isRecord(data)
    && data.launchId === expected.launchId && data.sessionId === expected.sessionId
    && data.taskId === expected.taskId && data.attemptId === expected.attemptId);
}

/** Pi starts terminal input before session_start. The parent pre-opens this
 * JSONL, so appendEntry persists immediately even before the first user turn. */
export default function registerChildReady(pi: ExtensionAPI): void {
  const { PI_SIGMA_CHILD, PI_SIGMA_VIEW_ONLY, PI_SIGMA_LAUNCH_ID: launchId,
    PI_SIGMA_SESSION_ID: sessionId, PI_SIGMA_TASK_ID: taskId, PI_SIGMA_ATTEMPT_ID: attemptId } = process.env;
  if (PI_SIGMA_CHILD !== "1" || PI_SIGMA_VIEW_ONLY === "1" || !launchId || !sessionId || !taskId || !attemptId) return;
  let sent = false;
  pi.on("session_start", (event, ctx) => {
    if (sent || (event.reason !== "startup" && event.reason !== "resume") || ctx.mode !== "tui" || !ctx.hasUI) return;
    if (ctx.sessionManager.getSessionId() !== sessionId || !ctx.sessionManager.getSessionFile()) return;
    pi.appendEntry(CHILD_READY_ENTRY, { launchId, sessionId, taskId, attemptId } satisfies ChildLaunch);
    sent = true;
  });
}
