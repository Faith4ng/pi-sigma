import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir, test } from "./temp-dir.ts";

test("node:test t.after cleans up even when the test body fails", () => {
  const root = tempDir("pi-sigma-after-semantics-");
  const victim = join(root, "victim");
  const fixture = join(root, "intentional-failure.mjs");
  writeFileSync(fixture, `
    import assert from "node:assert/strict";
    import { mkdirSync, rmSync } from "node:fs";
    import test from "node:test";
    const victim = ${JSON.stringify(victim)};
    test("intentional failure", (t) => {
      mkdirSync(victim);
      t.after(() => rmSync(victim, { recursive: true, force: true }));
      assert.fail("prove failure-path cleanup");
    });
  `, "utf8");

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--test", fixture], { encoding: "utf8", timeout: 10_000, env });
  assert.equal(child.status, 1, `fixture must really fail:\n${child.stdout}\n${child.stderr}`);
  assert.equal(existsSync(victim), false, `t.after did not run on ${process.version} after a failed test`);
});
