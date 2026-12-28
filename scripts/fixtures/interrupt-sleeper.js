import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A deliberately silent, long-running tool call for `probe:interrupt`.
 *
 * It publishes its own pid under a key the probe can compute without telling it
 * anything: this fixture is spawned by the child's `run` tool, so its parent pid
 * *is* the child pi's pid, which is the `task.pid` the parent already holds. That
 * choice is load-bearing twice over:
 *
 * - the task text stays free of machine-specific paths, so the child cannot be
 *   talked into writing somewhere unexpected, and
 * - `run` hands commands an empty environment by design (`runtime/modules/subagent/child/fixer-exec.ts`
 *   builds the child env from `PI_SIGMA_RUN_ENV_ALLOW`, default: nothing), so a
 *   fixture that asked for `PI_SIGMA_SCRATCH_ROOT` would die instantly - which is
 *   exactly what the first real run of this probe caught. The pid key needs no
 *   environment at all.
 */
const holdDir = join(tmpdir(), "pi-sigma-interrupt-sleeper");
mkdirSync(holdDir, { recursive: true });
const pidFile = process.argv[2] ?? join(holdDir, `${process.ppid}.pid`);
writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
await new Promise((resolve) => setTimeout(resolve, 90_000));
process.stdout.write("INTERRUPT-SLEEP-FINISHED\n");
