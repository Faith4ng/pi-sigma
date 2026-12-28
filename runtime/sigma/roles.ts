import { ROLE_TOOLS_FALLBACK } from "../generated/role-fallbacks.ts";

export const MAX_MODEL_FALLBACKS = 2 as const;
/** Symbolic fallback entry: resolved at dispatch to the parent session's provider/id. */
export const PARENT_MODEL_TOKEN = "parent" as const;

export const ROLES = ["explorer", "librarian", "fixer"] as const;
export type SigmaRole = (typeof ROLES)[number];

/**
 * The fallback child tool boundary, used only when a role profile file is
 * missing. The pane runner uses it to build Pi's native `--tools` allowlist;
 * the child guard uses the same value to reject a tool that somehow appears
 * through another registration path.
 *
 * The hand-maintained source is `runtime/agents/<role>.md`; this table is
 * generated from those files by `scripts/generate-role-fallbacks.ts`
 * (`npm run generate:roles`). The universe of *allowed* tool names is a
 * separate, code-owned whitelist (`KNOWN_CHILD_TOOLS` in `role-profile.ts`),
 * so a Markdown edit can narrow or reshape a role but never widen the boundary.
 */
export const ROLE_TOOLS: Record<SigmaRole, readonly string[]> = ROLE_TOOLS_FALLBACK;

/** Resume recommendations only; explicit resume still requires permissions, a preserved session and revive budget. */
export interface ReuseConfig {
  /** Recommendation cap per role; 0 hides recommendations without disabling explicit resume. */
  maxSessionsPerRole: number;
  /** Recommendation recency window; older sessions are not barred from explicit resume. */
  windowMinutes: number;
}
