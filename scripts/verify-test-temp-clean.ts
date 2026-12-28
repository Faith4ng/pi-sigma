/**
 * Regression guard for test-owned temporary directories: run the suite and fail
 * if it leaves any new directory behind in the OS temp root.
 *
 * Detection is a name-set difference, deliberately NOT a prefix allow-list. An
 * allow-list lets the thing under test decide what gets watched, so a fixture
 * that forgets to clean up stays invisible exactly when it is a new leak. The
 * first version of this check used a list of 18 prefixes mined from
 * `mkdtempSync` call sites, and it missed `sigma-herdr-test`: that fixture
 * builds a *fixed* path with `join(tmpdir(), ...)`, so no list derived from
 * `mkdtempSync` could ever have covered it.
 *
 * The loose pattern below is safe because this script never deletes anything.
 * Deletion stays the tests' own `t.after()` job (see test/temp-dir.ts), so
 * being over-broad here can only produce a false alarm to investigate, never
 * data loss. Contrast with the deletion paths, where a broad `/tmp/pi-sigma*`
 * glob is forbidden.
 *
 * The live runtime root `/tmp/pi-sigma` (state / tab-claims / task scratch) is
 * excluded twice over: it pre-exists every run so it can never appear in the
 * difference, and its name does not match the pattern, which requires a
 * trailing separator.
 */
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tabClaimsDir } from "../runtime/sigma/tab-claims.ts";
import { runTestProcess } from "./test-process.ts";

// Direct node invocation does not get npm's implicit package-root cwd.
// Normalize before taking snapshots or spawning the shell verification entry.
process.chdir(join(import.meta.dirname, ".."));

/** Any temp directory that looks like it belongs to a pi-sigma test. */
const TEST_TEMP_NAME = /^(pi[-_]sigma|sigma)[-_]/;

function snapshotTestTempDirectories(): Set<string> {
  return new Set(readdirSync(tmpdir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && TEST_TEMP_NAME.test(entry.name))
    .map((entry) => entry.name));
}

/**
 * The shared claim store is a *file* set inside the live root, invisible to the
 * directory-difference check above. A test that writes a claim without the
 * PI_SIGMA_TMP_ROOT seam leaves a zombie fence in the real directory — so any
 * new file there across a suite run is reported as a leak too.
 */
function snapshotClaimFiles(): Set<string> {
  try {
    return new Set(readdirSync(tabClaimsDir(), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name));
  } catch {
    return new Set(); // no store yet: nothing can have leaked into it
  }
}

const before = snapshotTestTempDirectories();
const claimsBefore = snapshotClaimFiles();
console.log(`node: ${process.version}`);
console.log(`test temp directories before the suite: ${before.size}`);
console.log(`claim files before the suite: ${claimsBefore.size}`);
const run = await runTestProcess("bash", ["scripts/test.sh"]);
const after = snapshotTestTempDirectories();
const leaked = [...after].filter((name) => !before.has(name)).sort();
const claimsAfter = snapshotClaimFiles();
const leakedClaims = [...claimsAfter].filter((name) => !claimsBefore.has(name)).sort();
console.log(`test temp directories after the suite: ${after.size}`);
console.log(`new test temp directories leaked: ${leaked.length}`);
if (leaked.length > 0) console.log(leaked.join("\n"));
console.log(`new claim files left in ${tabClaimsDir()}: ${leakedClaims.length}`);
if (leakedClaims.length > 0) console.log(leakedClaims.join("\n"));

if (run.error) {
  console.error(`the test suite could not complete: ${run.error.message}`);
  process.exit(1);
}
if (run.status !== 0) process.exit(run.status ?? 1);
if ((leaked.length > 0 || leakedClaims.length > 0) && !process.argv.includes("--allow-leaks")) {
  console.error("leak detected: each test root must be removed by test/temp-dir.ts's after hook, and claims must live under PI_SIGMA_TMP_ROOT");
  process.exit(1);
}
