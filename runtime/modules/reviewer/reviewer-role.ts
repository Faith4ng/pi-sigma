import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../sigma/host-runtime.ts";
import { reviewerEnvironment, type ReviewerScope } from "./child/reviewer-guard.ts";
import { REVIEWER_PROFILE_FALLBACK } from "../../generated/role-fallbacks.ts";
import { parseReviewerProfile, reviewerProfileData, ROLE_PROFILE_DIR, REVIEWER_TOOLS } from "../../sigma/role-profile.ts";

export type { ReviewerScope };

/** A missing profile may fall back; a dangling link, bad file or drift may not. */
export function loadReviewerProfile(dir = ROLE_PROFILE_DIR) {
  const path = join(dir, "reviewer.md");
  const builtin = reviewerProfileData(REVIEWER_PROFILE_FALLBACK, "generated reviewer fallback");
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return Object.freeze({ ...builtin, source: "builtin" as const });
  if (!entry.isFile() || entry.nlink !== 1) throw new Error(`${path}: expected an unlinked regular reviewer profile`);
  const profile = parseReviewerProfile(readFileSync(path, "utf8"), path);
  if (profile.instructions !== builtin.instructions || profile.tools.join() !== builtin.tools.join()) {
    throw new Error(`${path}: reviewer profile and generated fallback disagree`);
  }
  return Object.freeze({ ...profile, source: "file" as const });
}

/** Data for a dedicated launcher, deliberately not ChildRunOptions or a model selector. */
export function reviewerConfig(scope: ReviewerScope) {
  const profile = loadReviewerProfile();
  return Object.freeze({
    role: "reviewer" as const,
    sameModel: true, fresh: true, isolated: true, readOnly: true,
    source: profile.source,
    instructions: profile.instructions,
    tools: REVIEWER_TOOLS,
    extensions: Object.freeze([join(RUNTIME_DIR, "child", "access-guard.ts")]),
    env: reviewerEnvironment(scope),
  });
}
