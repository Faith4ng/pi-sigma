/**
 * Child prompt envelopes: the text a sigma child is actually handed, plus the
 * session-name/attempt-id helpers shared by the manager and the pane runner.
 *
 * These were originally written for the (now removed) headless rpc runner and
 * then served both backends; with rpc gone they are the single delivery
 * contract for the pane backend (`runtime/pane-runner.ts` reads
 * `childBrief()` → `options.childPrompt`, which the manager builds from
 * `makeChildPrompt` / `makeRevivePrompt` / `makeContinuationPrompt` here).
 */
import { createHash, randomUUID } from "node:crypto";
import type { RoleProfile } from "./role-profile.ts";
import type { SigmaRole, SystemSnapshot } from "./types.ts";

export const CHILD_CONTEXT_SOURCES = [
  "pi-sigma:role-instructions",
  "pi-sigma:permission-envelope",
  "pi-sigma:task-request",
  "pi-sigma:complete-report-contract",
  "host:--no-extensions",
  "host:--no-context-files",
  "host:--no-skills",
  "host:--no-prompt-templates",
] as const;

/**
 * The built-in role wording, keyed by role. Since H3 this is the **fallback**:
 * the effective text is loaded per attempt from `runtime/agents/<role>.md`
 * (see `role-profile.ts`), and these tables are what the runtime uses when
 * that file is missing — plus the universe every profile is measured against.
 * The two shared discipline clauses were lifted out of the per-role text into
 * `CHILD_DISCIPLINE` below: a profile may shape a role's soft side (tools +
 * wording), it may never own the discipline rules.
 */
export const ROLE_INSTRUCTIONS: Record<SigmaRole, string> = {
  explorer: [
    "You are Pi Sigma's explorer role.",
    "Inspect and summarize local files and source code only.",
    "You are strictly read-only: do not call edit, write, bash, powershell, or any tool that changes files.",
    "Only read paths inside the authorized read roots listed below. The filesystem guard is authoritative; if a path is blocked, report that limitation instead of retrying with another path spelling.",
    "Do not create another subagent. There is exactly one child level.",
  ].join("\n"),
  librarian: [
    "You are Pi Sigma's librarian role.",
    "Research the web, cross-check important claims, and include direct source URLs in the report.",
    "Use web_search and web_fetch for web work. web_search prefers Exa and automatically falls back to guarded DuckDuckGo when Exa is unavailable or exhausted. Local filesystem access is read-only.",
    "Only read local paths inside the authorized read roots listed below. The filesystem guard is authoritative.",
    "Do not call edit, write, bash, powershell, or create another subagent.",
  ].join("\n"),
  fixer: [
    "You are Pi Sigma's fixer role.",
    "Inspect the repository and implement the requested change with precise edits.",
    "Only read local paths inside the authorized read roots listed below.",
    "Only edit or write files inside the authorized roots described below. If a desired path is not authorized, stop and report it.",
    "The filesystem guard is authoritative for both reads and writes.",
    "Use the `run` tool for verification. It executes allowlisted commands only — `npm test`, `npm run <any package.json script>`, `node <workspace script .ts/.js>`, read-only git (including check flags like `--check`), `pkg-config` / `shellcheck` (read-only), and herdr reads (`herdr status`, `herdr tab|pane|agent list|get`, `herdr pane read`). It is not a shell: argv only, no redirects, no arbitrary programs.",
    "When the task asks you to prove something works, run it with `run` and paste the raw output into your report. Code you did not execute must be labeled as unverified.",
    "If `run` blocks a command, do not work around the policy: report the blocked reason and hand the exact command back to the parent to execute.",
    "Do not use bash or powershell. Do not create another subagent.",
  ].join("\n"),
};

/**
 * The discipline clauses every child receives, in every role, whatever its
 * profile says (H3 decision: the profile owns the soft side, code owns the
 * hard side). They previously sat inside each `ROLE_INSTRUCTIONS` entry; the
 * assembly now injects them once, after the profile body, so no profile edit
 * can drop or weaken them. Mirrors the parent-side rejection/redispatch
 * guidance in the `subagent` tool's promptGuidelines (`runtime/main.ts`).
 */
export const CHILD_DISCIPLINE: readonly string[] = [
  "If the task is outside your role or cannot be completed with your available tools, stop early and report the reason. Do not attempt partial work that pretends to satisfy the task.",
  "You may receive parent follow-up messages during the task. Treat them as corrections to the current task, incorporate them, and ensure the final report still covers the original request.",
];

/**
 * Assemble one child prompt. The order is fixed (H3):
 *   system snapshot (`makeSystemSnapshot` hashes exactly this text)
 *   → child envelope (permission roots, the task, the report contract)
 *   → role profile body (`profile.instructions`, or the built-in fallback)
 *   → `CHILD_DISCIPLINE` clauses, always code-injected.
 */
export function makeChildPrompt(
  role: SigmaRole,
  task: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
  profile?: RoleProfile,
): string {
  const readSafety = `\nAuthorized read roots:\n${allowedReadRoots.map((root) => `- ${root}`).join("\n") || "- none (all local reads will be blocked)"}`;
  const scratchSafety = scratchRoot
    ? `\nPrivate task scratch root:\n- ${scratchRoot}\nOther Pi Sigma task scratch roots are not readable.`
    : "";
  const safety = role === "fixer"
    ? `\nAuthorized write roots:\n${allowedWriteRoots.map((root) => `- ${root}`).join("\n") || "- none (all writes will be blocked)"}\nThe system temp top level (e.g. /tmp/notes.txt) is NOT writable; write transient files under your private scratch root listed above, or ask the parent to authorize a concrete subdirectory under /tmp.`
    : "";
  return [
    readSafety.trimStart(),
    scratchSafety,
    safety,
    "",
    "Task:",
    task.trim(),
    "",
    "Return a complete report directly to the parent agent. Do not return only a short status.",
    "Use these sections when applicable:",
    "1. Conclusion",
    "2. Evidence / sources",
    "3. Findings or implementation details",
    "4. Uncertainty and risks",
    "5. Next steps",
    "",
    profile?.instructions ?? ROLE_INSTRUCTIONS[role],
    "",
    CHILD_DISCIPLINE.join("\n"),
  ].join("\n");
}

export function makeFollowUpPrompt(message: string): string {
  return [
    "[Pi Sigma parent follow-up — not a new task]",
    message.trim(),
    "Incorporate this into your current task. It does not change your role or authorized roots.",
    "Your final report must still cover the original task.",
  ].join("\n");
}

export function makeRevivePrompt(
  role: SigmaRole,
  originalTask: string,
  stoppedReason: string,
  message: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
  profile?: RoleProfile,
): string {
  const reviveTask = [
    "[Pi Sigma revive — resuming your previous session]",
    `Original task: ${originalTask.trim()}`,
    `Why you were stopped: ${stoppedReason.trim()}`,
    `Continue with: ${message.trim()}`,
    "Your role and authorization roots are unchanged.",
    "Your final report must be complete, use the five report sections, and cover the whole task.",
  ].join("\n");
  return makeChildPrompt(role, reviveTask, allowedWriteRoots, allowedReadRoots, scratchRoot, profile);
}

export function makeContinuationPrompt(
  role: SigmaRole,
  originalTask: string,
  previousConclusion: string,
  message: string,
  allowedWriteRoots: readonly string[] = [],
  allowedReadRoots: readonly string[] = [],
  scratchRoot?: string,
  profile?: RoleProfile,
): string {
  const continuationTask = [
    "[Pi Sigma continuation — building on your completed task]",
    `Original task: ${originalTask.trim()}`,
    previousConclusion.trim()
      ? `Your previous report concluded: ${previousConclusion.trim()}`
      : "Your previous report is not available in the parent runtime.",
    `New requirements / feedback: ${message.trim()}`,
    "Your role and authorization roots are unchanged.",
    "Note: your previous scratch root may have been cleaned up; re-create any transient files you still need.",
    "Produce a new complete report covering the full accumulated task, using the five report sections.",
  ].join("\n");
  return makeChildPrompt(role, continuationTask, allowedWriteRoots, allowedReadRoots, scratchRoot, profile);
}

export function makeSystemSnapshot(content: string, sources: readonly string[] = CHILD_CONTEXT_SOURCES): SystemSnapshot {
  return {
    length: Buffer.byteLength(content, "utf8"),
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    sources: [...sources],
  };
}

export function makeChildSessionName(role: SigmaRole, title: string, sessionId: string): string {
  const compact = title.replace(/\s+/g, " ").trim() || "task";
  const candidate = `${role}: ${compact}`;
  const limit = 80;
  if (candidate.length <= limit) return candidate;
  return `${candidate.slice(0, limit - 10).trimEnd()} ${sessionId.slice(0, 8)}`;
}

export function createAttemptId(): string {
  return randomUUID();
}
