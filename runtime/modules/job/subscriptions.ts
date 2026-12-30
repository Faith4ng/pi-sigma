import { hostState, reloadHandoff, RUNTIME_DIR, type ReloadHandoff } from "../../sigma/host-runtime.ts";
import { sameOwner, type BuildOwner, type BuildStatus, type JobKind } from "./store.ts";
export { sameOwner };

export interface Subscription {
  generation: number;
  continueAfter: boolean;
}

/** Data only: Pi invalidates the old API and context on reload. */
export interface JobSubscriptions {
  owner: BuildOwner;
  generation: number;
  eligible: boolean;
  watching: Map<string, Subscription>;
  pending: Map<string, BuildStatus>;
  /** Explicitly rejected batches get one retry, even across a reload. */
  retrying?: Set<string>;
}

function isJobSubscriptions(value: unknown): value is JobSubscriptions {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<JobSubscriptions>;
  return !!state.owner && typeof state.owner.sessionId === "string" && typeof state.owner.sessionFile === "string" &&
    typeof state.generation === "number" && typeof state.eligible === "boolean" &&
    state.watching instanceof Map && state.pending instanceof Map &&
    (state.retrying === undefined || state.retrying instanceof Set);
}

// A pre-upgrade session_shutdown writes both kinds into this single registry.
// Consume each old entry once, even if a newer slot wins or the owner changed.
const legacy = hostState(`job-subscriptions:${RUNTIME_DIR}`,
  () => new Map<JobKind, unknown>(), (value) => value instanceof Map);

// One handoff per tool kind, consumed by the next session_start, never a disk scan.
const handoffs: Record<JobKind, ReloadHandoff<JobSubscriptions>> = {
  build: reloadHandoff<JobSubscriptions>(`job-subscriptions:${RUNTIME_DIR}:build`, isJobSubscriptions),
  job: reloadHandoff<JobSubscriptions>(`job-subscriptions:${RUNTIME_DIR}:job`, isJobSubscriptions),
};

export function saveForReload(kind: JobKind, state: JobSubscriptions): void {
  if (state.watching.size || state.pending.size) handoffs[kind].save(state);
  else handoffs[kind].clear();
}

export function openSubscriptions(kind: JobKind, owner: BuildOwner | undefined, reload: boolean): JobSubscriptions | undefined {
  const previous = legacy.get(kind);
  legacy.delete(kind);
  const saved = handoffs[kind].take() ?? (isJobSubscriptions(previous) ? previous : undefined);
  if (!owner) return undefined;
  if (reload && saved && sameOwner(owner, saved.owner)) return saved;
  return { owner, generation: 0, eligible: false, watching: new Map(), pending: new Map() };
}
