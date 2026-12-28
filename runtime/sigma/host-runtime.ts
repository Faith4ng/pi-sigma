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
