import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ROLE_TOOLS } from "../sigma/roles.ts";
import { hasReviewerBoundary, reviewerGuard } from "../modules/reviewer/child/reviewer-guard.ts";
import { allowedSubagentTools, registerSubagentGuard } from "../modules/subagent/child/access-guard.ts";

export { appendTempWriteGuidance, guardToolPath, workspaceCoherenceWarning } from "../modules/subagent/child/access-guard.ts";

/** Route before parsing ordinary roots. A mismatched scope must never inherit them. */
export default function registerAccessGuard(pi: ExtensionAPI): void {
  const roleName = process.env.PI_SIGMA_ROLE?.trim();
  if (hasReviewerBoundary(process.env) || !roleName || !Object.hasOwn(ROLE_TOOLS, roleName)) {
    const policy = reviewerGuard(process.env);
    pi.on("tool_call", async (event, ctx) => policy.check(event, ctx));
    return;
  }
  registerSubagentGuard(pi, roleName);
}

export function allowedToolsForChild(roleName: string | undefined): Set<string> {
  if (hasReviewerBoundary(process.env) || roleName === "reviewer") {
    return new Set(roleName === "reviewer" ? reviewerGuard(process.env).tools : []);
  }
  return allowedSubagentTools(roleName);
}
