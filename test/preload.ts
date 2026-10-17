import { isolateAgentDir } from "./isolate-agent-dir.ts";

/**
 * Point every test process at a throwaway agent dir before any suite loads.
 *
 * Individual suites call `isolateAgentDir()` themselves when they assert on a
 * default, but that relies on the author remembering. Two ways to forget:
 *
 * - the suite never mentions configuration, yet something it constructs reaches
 *   the settings file transitively (the reuse pool geometry is read inside the
 *   `TaskManager` constructor, so a suite that never says `reuseConfig` still
 *   depends on it);
 * - a suite only asserts on a default and looks fine on the author's machine,
 *   where the file is absent, then fails for anyone who has tuned that key.
 *
 * Both are silent, and both make a suite pass for one developer and fail for
 * another, so the isolation is applied here as well — from `bash scripts/test.sh`,
 * which passes this file via `--import`, every suite is isolated whether or not it
 * asked. Suites that do ask re-point the variable at their own directory, which
 * is harmless: the last one wins and each is a temp dir.
 *
 * Running `node --test` directly still skips this file, so the per-suite calls
 * are the contract and this is the backstop.
 */
isolateAgentDir();
