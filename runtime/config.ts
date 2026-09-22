/**
 * Runtime accessors for every user-facing knob.
 *
 * The configuration surface is the settings file (`<agentDir>/pi-sigma.json`)
 * and nothing else. Environment variables deliberately do **not** participate:
 * a distributed extension must be configurable through its own UI, and a shell
 * profile is not part of an extension's contract.
 *
 * `loadSettings()` already merges the file onto the defaults and clamps every
 * field, so these accessors are plain reads of the cached document — no disk
 * I/O (the report card resolves on every repaint) and no parsing. A field the
 * file omits is simply its default.
 *
 * Two accessor families look like config but are not, and keep reading the
 * environment because they are runtime plumbing rather than user choice:
 *
 *  - the librarian values are resolved here and *forwarded* into a child's
 *    environment at spawn (`childEnv` in `pane-runner.ts`); the child reads
 *    `process.env` because that is the only channel it has;
 *  - `EXA_API_KEY` / `TAVILY_API_KEY` stay parent-owned secrets and are never
 *    written to a settings file.
 */
import { currentSettings } from "./settings.ts";
import type { ReuseConfig } from "./types.ts";

// ---------------------------------------------------------------- limits

/** Concurrent child ceiling; extras wait in the queue. */
export function maxActiveChildren(): number {
  return currentSettings().limits.maxActiveChildren;
}

/** Automatic attempts before a task is recorded as failed. */
export function maxAttempts(): number {
  return currentSettings().limits.maxAttempts;
}

/** How often a settled task may be revived in its preserved session. */
export function maxRevives(): number {
  return currentSettings().limits.maxRevives;
}

export type ModelFallbackBudget = { cap: number };

/**
 * Fallback tiers offered after the primary model fails; 0 disables the chain.
 *
 * The settings value is already clamped to 0..`MAX_MODEL_FALLBACKS` on load, so
 * an impossible value is rejected at the door rather than at dispatch.
 */
export function modelFallbackBudget(): ModelFallbackBudget {
  return { cap: currentSettings().limits.modelFallbacks };
}

/** Session-reuse pool geometry. A fresh object each call, never shared state. */
export function reuseConfig(): ReuseConfig {
  const { reuseSessionsPerRole, reuseWindowMinutes } = currentSettings().limits;
  return { maxSessionsPerRole: reuseSessionsPerRole, windowMinutes: reuseWindowMinutes };
}

/** Default wall clock in seconds when a dispatch omits `timeoutSeconds`. */
export function defaultTimeoutSeconds(): number {
  return currentSettings().limits.defaultTimeoutSeconds;
}

// ----------------------------------------------------------- supervision

/** No-activity budget for a role. Fixer keeps its own budget by design. */
export function stalledThresholdMsFor(role: "explorer" | "librarian" | "fixer"): number {
  const supervision = currentSettings().supervision;
  return role === "fixer" ? supervision.stalledMsFixer : supervision.stalledMs;
}

/** Global no-activity budget, shared by every non-fixer role. */
export function stalledThresholdMs(): number {
  return currentSettings().supervision.stalledMs;
}

/** Grace window between a child's `done` and its settle; 0 is legal. */
export function doneGraceMs(): number {
  return currentSettings().supervision.doneGraceMs;
}

// ---------------------------------------------------------------- panes

/** Finished child-tab retention; 0 closes it as soon as the report lands. */
export function finishedPaneTtlMs(): number {
  return currentSettings().panes.finishedPaneTtlMs;
}

// -------------------------------------------------------- notifications

/** Wake the parent when a child goes quiet. */
export function stalledPushEnabled(): boolean {
  return currentSettings().notifications.stalledPush;
}

/** Pushes per stalled episode. */
export function stalledPushLimit(): number {
  return currentSettings().notifications.stalledPushLimit;
}

/** Wake the parent when a child is interrupted. */
export function interruptPushEnabled(): boolean {
  return currentSettings().notifications.interruptPush;
}

/** Repeat interval for the "waiting for a human" notice. */
export function blockedRepeatMs(): number {
  return currentSettings().notifications.blockedRepeatMs;
}

/** Notice budget per waiting episode; 0 silences it, the board keeps the state. */
export function blockedNotifyLimit(): number {
  return currentSettings().notifications.blockedNotifyLimit;
}

// ------------------------------------------------------------- authorization

/**
 * The answer policy for the child-path authorization dialog, snapped at the
 * moment a dialog appears so a mid-dialog edit cannot change the verdict it is
 * about to produce.
 */
export interface AuthorizationPolicy {
  enabled: boolean;
  timeoutMs: number;
  timeoutAction: "accept" | "deny";
}

/**
 * Snapshot of the automatic path-authorization policy.
 *
 * Returns a fresh object per call (like `reuseConfig`) because the caller
 * captures it before awaiting a dialog; sharing the cached settings object
 * would let a save mutate the policy underneath a pending timer.
 */
export function authorizationPolicy(): AuthorizationPolicy {
  const { enabled, timeoutMs, timeoutAction } = currentSettings().authorization;
  return { enabled, timeoutMs, timeoutAction };
}

// -------------------------------------------------------------- librarian

export type WebProviderName = "exa" | "tavily" | "duckduckgo";

/** Preferred search backend, forwarded to a librarian child at spawn. */
export function webProvider(): WebProviderName {
  return currentSettings().librarian.webProvider;
}

/** Egress trust mode, forwarded to a librarian child at spawn. */
export function egressTrust(): "" | "proxy" {
  return currentSettings().librarian.egressTrust;
}

/** Extra egress CIDRs, forwarded to a librarian child at spawn. */
export function trustedEgressCidrs(): string {
  return currentSettings().librarian.trustedEgressCidrs;
}

// ---------------------------------------------------------------- display

/** Collapsed report-card preview lines, already clamped to [1, 20]. */
export function cardPreviewLineCount(): number {
  return currentSettings().display.cardLines;
}
