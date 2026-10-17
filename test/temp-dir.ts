import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest, { type TestContext } from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";

const currentTest = new AsyncLocalStorage<TestContext>();
const ownedDirectories = new WeakMap<TestContext, Set<string>>();

/**
 * The test wrapper installs the current node:test context for fixture helpers.
 * AsyncLocalStorage keeps it scoped across awaited work and concurrent tests.
 */
export const test = (
  name: string,
  fn: (context: TestContext) => void | Promise<void>,
): ReturnType<typeof nodeTest> => nodeTest(name, async (context) => {
  ownedDirectories.set(context, new Set());
  try { await currentTest.run(context, () => fn(context)); }
  finally {
    // node:test runs after hooks in registration order. Register deletion only
    // after the body has installed/awaited its own teardown hooks; otherwise a
    // late writer recreates an already-deleted fixture directory.
    context.after(() => {
      for (const root of ownedDirectories.get(context) ?? []) rmSync(root, { recursive: true, force: true });
      ownedDirectories.delete(context);
    });
  }
});

/** Create a temporary root whose idempotent cleanup also runs after failures. */
export function tempDir(prefix: string): string {
  const context = currentTest.getStore();
  if (!context) throw new Error("tempDir() must be called inside test/temp-dir.ts's test() wrapper");
  const root = mkdtempSync(join(tmpdir(), prefix));
  ownedDirectories.get(context)!.add(root);
  return root;
}
