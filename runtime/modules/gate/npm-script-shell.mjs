import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { blockedShell } from "./policy.ts";

// Check the exact source npm is about to pass to its shell, after npm has
// resolved the package, script, and quoted argument forwarding.
export function runNpmScriptShell(argv, shell, execute = spawnSync) {
  const [flag, source] = argv;
  if (flag !== "-c" || typeof source !== "string" || !shell || !isAbsolute(shell)) {
    return { code: 126, reason: "pi-gate refused unrecognized npm shell input" };
  }
  const blocked = blockedShell(source);
  if (blocked) return { code: 126, reason: `pi-gate blocked ${blocked} in a Sigma npm script` };

  const result = execute(shell, argv, { stdio: "inherit" });
  if (result.error) return { code: 126, reason: "pi-gate could not start the configured npm shell" };
  return { code: result.status ?? (result.signal ? 128 + (constants.signals[result.signal] ?? 1) : 1) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runNpmScriptShell(process.argv.slice(2), process.env.PI_GATE_NPM_REAL_SHELL);
  if (result.reason) console.error(result.reason);
  process.exitCode = result.code;
}
