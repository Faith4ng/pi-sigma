import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, tempDir } from "./temp-dir.ts";

const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
const aliases = [
  ["probe:stalled:ab", "npm run probe:stalled && npm run probe:stalled:unrescued"],
  ["probe:stalled:tool:ab", "npm run probe:stalled:tool && npm run probe:stalled:tool:unrescued"],
] as const;

// Intercept both supported command spellings. No live provider, Pi, Herdr or
// nested package lifecycle runs: only the alias's shell exit/short-circuit logic.
const shim = `#!/bin/sh
arm=first
case "$*" in *unrescued*) arm=second ;; esac
if [ "$PI_SIGMA_GENERATION_BRIDGE" = 0 ] || [ "$PI_SIGMA_TOOL_INFLIGHT" = 0 ]; then arm=second; fi
printf '%s\\n' "$arm" >> "$SIGMA_AB_LOG"
if [ "$arm" = first ]; then exit "$SIGMA_FIRST_EXIT"; else exit "$SIGMA_SECOND_EXIT"; fi
`;

for (const [name, legacy] of aliases) {
  for (const [first, second, expected, arms] of [
    [37, 0, 37, "first\n"],
    [0, 23, 23, "first\nsecond\n"],
    [0, 0, 0, "first\nsecond\n"],
  ] as const) {
    test(`${name}: first=${first}, second=${second} preserves failure and runs only permitted arms`, () => {
      const root = tempDir("pi-sigma-ab-gate-");
      const bin = join(root, "bin");
      mkdirSync(bin);
      for (const executable of ["node", "npm"]) writeFileSync(join(bin, executable), shim, { mode: 0o700 });
      for (const [index, alias] of [scripts[name], legacy].entries()) {
        const log = join(root, `arms-${index}`);
        const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, SIGMA_AB_LOG: log,
          SIGMA_FIRST_EXIT: String(first), SIGMA_SECOND_EXIT: String(second) };
        delete env.PI_SIGMA_GENERATION_BRIDGE;
        delete env.PI_SIGMA_TOOL_INFLIGHT;
        let status = 0;
        try { execFileSync("sh", ["-c", alias], { env, stdio: "pipe", timeout: 5_000 }); }
        catch (error) { status = (error as { status: number }).status; }
        assert.equal(status, expected, alias);
        assert.equal(readFileSync(log, "utf8"), arms, alias);
      }
    });
  }
}
