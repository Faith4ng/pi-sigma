/** Reload keeps the process alive: retain controllers, queues and delivery state. */
export function hostState<T>(key: string, create: () => T): T {
  const symbol = Symbol.for(`pi-sigma:${key}`);
  const host = globalThis as Record<symbol, unknown>;
  return (host[symbol] ??= create()) as T;
}
