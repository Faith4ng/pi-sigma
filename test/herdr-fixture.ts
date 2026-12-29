import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { tempDir } from "./temp-dir.ts";

const fixtures = new WeakMap<TestContext, string>();

/** Real child processes and pipes on both platforms, without a live Herdr server. */
export function stubHerdrCli(t: TestContext, body: string): void {
  let path = fixtures.get(t);
  if (!path) {
    path = join(tempDir("sigma-herdr-cli-"), "herdr.cjs");
    fixtures.set(t, path);
    const previous = process.env.HERDR_BIN_PATH;
    t.after(() => {
      if (previous === undefined) delete process.env.HERDR_BIN_PATH;
      else process.env.HERDR_BIN_PATH = previous;
    });
    if (process.platform === "win32") {
      // Windows cannot exec a shebang. Adapt only this exact fixture path
      // and leave the real argv, options, signal, stdio and exit handling intact.
      const mocks = (["execFile", "execFileSync"] as const).map((method) => {
        const original = childProcess[method];
        return t.mock.method(childProcess, method, (file: string, args: string[], ...rest: unknown[]) =>
          Reflect.apply(original, childProcess, file === path
            ? [process.execPath, [path, ...args], ...rest]
            : [file, args, ...rest]));
      });
      syncBuiltinESMExports();
      t.after(() => {
        for (const mock of mocks) mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
  }
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
  process.env.HERDR_BIN_PATH = path;
}

export function failingHerdrCli(t: TestContext, code: string, message: string): void {
  const response = JSON.stringify({ id: "x", error: { code, message } });
  stubHerdrCli(t, `process.stderr.write(${JSON.stringify(response)}); process.exitCode = 1;`);
}
