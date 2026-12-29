import type { BuildJob, JobKind } from "./store.ts";

const STOP_GRACE_MS: Record<JobKind, number> = { build: 1_000, job: 30_000 };
export const DRAIN_GRACE_MS = 1_500;
const RESULT_WRITE_GRACE_MS = 5_000;
const MIN_OBSERVATION_MS = 8_000;

export function validStopGrace(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 300_000;
}

/** Legacy manifests have neither a kind nor a grace period. */
export function effectiveStopGraceMs({ kind, stopGraceMs }: Pick<BuildJob, "kind" | "stopGraceMs">): number {
  return stopGraceMs !== undefined && validStopGrace(stopGraceMs)
    ? stopGraceMs : STOP_GRACE_MS[kind === "job" ? "job" : "build"];
}

/** Only the observer waits for cleanup. The command still stops at deadlineAt. */
export function resultObservationDeadline(job: BuildJob): number {
  const cleanupMs = effectiveStopGraceMs(job) + DRAIN_GRACE_MS + RESULT_WRITE_GRACE_MS;
  return job.deadlineAt + Math.max(MIN_OBSERVATION_MS, cleanupMs);
}
