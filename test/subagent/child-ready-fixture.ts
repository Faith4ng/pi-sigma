import { appendFileSync } from "node:fs";
import { CHILD_READY_ENTRY } from "../../runtime/modules/subagent/child/startup-ready.ts";
import { findSessionFile } from "../../runtime/sigma/transcript-reader.ts";

/** Simulate Pi accepting terminal input inside a fake Herdr pane. */
export function acknowledgeChild(dir: string, env: Record<string, string>): void {
  const sessionId = env.PI_SIGMA_SESSION_ID;
  const path = findSessionFile(dir, sessionId);
  if (!path || !env.PI_SIGMA_LAUNCH_ID) throw new Error("missing child launch identity");
  const data = { sessionId, launchId: env.PI_SIGMA_LAUNCH_ID, taskId: env.PI_SIGMA_TASK_ID, attemptId: env.PI_SIGMA_ATTEMPT_ID };
  appendFileSync(path, JSON.stringify({ type: "custom", customType: CHILD_READY_ENTRY, data }) + "\n");
}
