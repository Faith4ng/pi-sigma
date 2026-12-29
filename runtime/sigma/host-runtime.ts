import { resolve } from "node:path";

// Stable across module moves: used by child launchers and pre-reload host registries.
export const RUNTIME_DIR = resolve(import.meta.dirname, "..");

/** Reload keeps the process alive. A compatibility check can replace an unusable value without changing its key. */
export function hostState<T>(key: string, create: () => T, isCompatible?: (value: unknown) => boolean): T {
  const symbol = Symbol.for(`pi-sigma:${key}`);
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[symbol];
  if (existing != null && (!isCompatible || isCompatible(existing))) return existing as T;
  return (host[symbol] = create());
}

/** Data-only one-shot handoff consumed by the next session_start after a same-process /reload. */
export interface ReloadHandoff<T> {
  /** Store a value for the next session_start; undefined clears the slot. */
  save(value: T | undefined): void;
  /** Take and clear the stored value. Values that fail the compatibility check are discarded. */
  take(): T | undefined;
  /** Clear the stored value without taking it. */
  clear(): void;
}

interface HandoffSlot<T> {
  hasValue: boolean;
  value?: T;
}

function isHandoffSlot(value: unknown): value is HandoffSlot<unknown> {
  if (!value || typeof value !== "object") return false;
  return typeof (value as Partial<HandoffSlot<unknown>>).hasValue === "boolean";
}

/**
 * Process-lifetime handoff slot owned by one feature key. The compatibility check protects
 * the next runtime from stale shapes after a /reload lands on newer code.
 */
export function reloadHandoff<T>(key: string, isCompatible?: (value: unknown) => value is T): ReloadHandoff<T> {
  const slot = hostState<HandoffSlot<T>>(`handoff:${key}`, () => ({ hasValue: false }), isHandoffSlot);
  return {
    save(value) {
      slot.value = value;
      slot.hasValue = value !== undefined;
    },
    take() {
      const value = slot.hasValue ? slot.value : undefined;
      slot.value = undefined;
      slot.hasValue = false;
      if (value !== undefined && isCompatible && !isCompatible(value)) return undefined;
      return value;
    },
    clear() {
      slot.value = undefined;
      slot.hasValue = false;
    },
  };
}

/** Shared framework surface for sibling Pi extensions loaded in the same process. */
export interface HostFramework {
  hostState<T>(key: string, create: () => T, isCompatible?: (value: unknown) => boolean): T;
  reloadHandoff<T>(key: string, isCompatible?: (value: unknown) => value is T): ReloadHandoff<T>;
}

const HOST_FRAMEWORK = Symbol.for("pi-sigma:host");
const sharedHost = globalThis as Record<symbol, unknown>;
let framework = sharedHost[HOST_FRAMEWORK] as Partial<HostFramework> | undefined;
if (!framework || typeof framework !== "object") {
  framework = {};
  sharedHost[HOST_FRAMEWORK] = framework;
}
framework.hostState ??= hostState;
framework.reloadHandoff ??= reloadHandoff;
