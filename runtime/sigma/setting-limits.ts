import { MAX_MODEL_FALLBACKS } from "./roles.ts";

/** The persisted document, settings controls and compatibility exports use the same rules. */
export const NUMERIC_SETTINGS = {
  maxActiveChildren: { initial: 3, min: 1, max: 32 },
  maxAttempts: { initial: 3, min: 1, max: 10 },
  maxRevives: { initial: 3, min: 0, max: 10 },
  modelFallbacks: { initial: MAX_MODEL_FALLBACKS, min: 0, max: MAX_MODEL_FALLBACKS },
  reuseSessionsPerRole: { initial: 2, min: 0, max: 32 },
  reuseWindowMinutes: { initial: 120, min: 0, max: 10_080 },
  defaultTimeoutSeconds: { initial: 1_800, min: 1, max: 86_400 },
  stalledMs: { initial: 180_000, min: 1_000, max: 86_400_000 },
  stalledMsFixer: { initial: 300_000, min: 1_000, max: 86_400_000 },
  doneGraceMs: { initial: 30_000, min: 0, max: 10 * 60_000 },
  finishedPaneTtlMs: { initial: 5 * 60_000, min: 0, max: 86_400_000 },
  stalledPushLimit: { initial: 2, min: 0, max: 100 },
  blockedRepeatMs: { initial: 300_000, min: 0, max: 86_400_000 },
  blockedNotifyLimit: { initial: 6, min: 0, max: 100 },
  cardLines: { initial: 1, min: 1, max: 20 },
  timeoutMs: { initial: 30_000, min: 1_000, max: 86_400_000 },
} as const;

export function numberAt(value: unknown, rule: { initial: number; min: number; max: number }): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return rule.initial;
  return Math.min(rule.max, Math.max(rule.min, Math.floor(value)));
}

/** Node coerces both zero and overflowing timer delays to 1 ms. Validate after truncation. */
export function positiveMilliseconds(value: string | undefined, fallback: number, minimum = 1): number {
  const ms = Math.floor(Number(value));
  return ms >= minimum && ms <= 2_147_483_647 ? ms : fallback;
}
