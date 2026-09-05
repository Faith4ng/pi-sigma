import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest, { type TestContext } from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";

const currentTest = new AsyncLocalStorage<TestContext>();

/**
 * The test wrapper installs the current node:test context for fixture helpers.
 * AsyncLocalStorage keeps it scoped across awaited work and concurrent tests.
 */
export const test = (
  name: string,
  fn: (context: TestContext) => void | Promise<void>,
): ReturnType<typeof nodeTest> => nodeTest(name, (context) => currentTest.run(context, () => fn(context)));

/** Create a temporary root whose idempotent cleanup also runs after failures. */
export function tempDir(prefix: string): string {
  const context = currentTest.getStore();
  if (!context) throw new Error("tempDir() must be called inside test/temp-dir.ts's test() wrapper");
  const root = mkdtempSync(join(tmpdir(), prefix));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
