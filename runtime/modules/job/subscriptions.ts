import { hostState, RUNTIME_DIR } from "../../sigma/host-runtime.ts";
import type { BuildOwner, BuildStatus, JobKind } from "./store.ts";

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
}

// One handoff per tool, consumed by the next session_start, never a disk scan.
const handoffs = hostState(`job-subscriptions:${RUNTIME_DIR}`, () => new Map<JobKind, JobSubscriptions>());

export function sameOwner(a: BuildOwner, b: BuildOwner): boolean {
  return a.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
}

export function saveForReload(kind: JobKind, state: JobSubscriptions): void {
  if (state.watching.size || state.pending.size) handoffs.set(kind, state);
}

export function openSubscriptions(kind: JobKind, owner: BuildOwner | undefined, reload: boolean): JobSubscriptions | undefined {
  const saved = handoffs.get(kind);
  handoffs.delete(kind);
  if (!owner) return undefined;
  if (reload && saved && sameOwner(owner, saved.owner)) return saved;
  return { owner, generation: 0, eligible: false, watching: new Map(), pending: new Map() };
}
