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
 * The pattern only reports leaks. Fixture cleanup belongs to the tests'
 * `t.after()` hooks (see test/temp-dir.ts). No match is ever deleted.
 *
 * The live runtime directory `pi-sigma` does not match the pattern. To also
 * check nested ledgers and scratch files, --isolated runs the suite in a
 * fresh temp root. Only that exact root is removed after inspection.
 */
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { tabClaimsDir } from "../runtime/sigma/tab-claims.ts";
import { runTestProcess } from "./test-process.ts";

// Direct node invocation does not get npm's implicit package-root cwd.
// Normalize before taking snapshots or spawning the shell verification entry.
process.chdir(join(import.meta.dirname, ".."));

const isolatedRoot = process.argv.includes("--isolated") ? mkdtempSync(resolve(tmpdir(), "ps-")) : undefined;
if (isolatedRoot) {
  process.once("exit", () => rmSync(isolatedRoot, { recursive: true, force: true }));
  process.env.TMPDIR = process.env.PI_SIGMA_TMP_ROOT = isolatedRoot;
}

function isolatedRuntimeFiles(root: string): number {
  const entry = readdirSync(root, { withFileTypes: true }).find((child) => child.name === "pi-sigma");
  if (!entry) return 0;
  if (!entry.isDirectory()) return 1; // A link is a leak. Never inspect its target.
  // Node's recursive readdir can follow directory links even with Dirents.
  const pending = [join(root, entry.name)];
  let count = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory()) pending.push(join(dir, child.name));
      else count++;
    }
  }
  return count;
}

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
    if (isolatedRoot && (!lstatSync(join(isolatedRoot, "pi-sigma")).isDirectory() || !lstatSync(tabClaimsDir()).isDirectory())) return new Set();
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
const runtimeFiles = isolatedRoot ? isolatedRuntimeFiles(isolatedRoot) : 0;
if (isolatedRoot) console.log(`isolated runtime files left: ${runtimeFiles}`);

if (run.error) {
  console.error(`the test suite could not complete: ${run.error.message}`);
  process.exit(1);
}
if (run.status !== 0) process.exit(run.status ?? 1);
if ((leaked.length > 0 || leakedClaims.length > 0 || runtimeFiles > 0) && !process.argv.includes("--allow-leaks")) {
  console.error("leak detected: each test must clean up its own temporary directories, runtime files and claims");
  process.exit(1);
}
