import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { tempDir, test } from "./temp-dir.ts";

const exec = promisify(execFile);
const sourceScripts = join(import.meta.dirname, "../scripts");

test("verification has no npm test alias or package install lifecycle hook", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(Object.hasOwn(scripts, "test"), false, "use bash scripts/test.sh directly");
  assert.equal(Object.hasOwn(scripts, "install"), false, "package registration must remain explicit");
});

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  try {
    return { status: 0, ...await exec(command, args, { cwd, env, timeout: 15_000 }) };
  } catch (error: any) {
    if (typeof error.code !== "number") throw error;
    return { status: error.code, stdout: String(error.stdout), stderr: String(error.stderr) };
  }
}

function executable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function typecheckFixture(pointer: string | undefined, compilerStatus = 0) {
  const root = join(tempDir("sigma-typecheck-entry-"), "repo with spaces");
  const install = join(root, "managed install");
  const target = join(install, "releases/linked-fixture/node_modules/@earendil-works/pi-coding-agent");
  for (const dir of ["scripts", "node_modules/.bin", "node_modules/@earendil-works", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(root, "node_modules/@earendil-works/pi-coding-agent"));
  copyFileSync(join(sourceScripts, "typecheck.sh"), join(root, "scripts/typecheck.sh"));
  if (pointer !== undefined) writeFileSync(join(install, "current-version"), pointer);
  const marker = join(root, "compiler-ran");
  executable(join(root, "node_modules/.bin/tsc"), `#!/usr/bin/env bash\nprintf ran > "$COMPILER_MARKER"\nexit ${compilerStatus}\n`);
  // Simulate an environment without readlink -f, without changing the host.
  executable(join(root, "bin/readlink"), "#!/usr/bin/env bash\necho 'readlink: unsupported option' >&2\nexit 2\n");
  return { root, marker, env: { ...process.env, PI_MANAGED_INSTALL_ROOT: install, COMPILER_MARKER: marker, PATH: `${join(root, "bin")}:${process.env.PATH}` } };
}

test("typecheck validates matching managed links without readlink -f (including spaces)", async () => {
  const f = typecheckFixture("linked-fixture\n");
  const result = await run("bash", ["scripts/typecheck.sh"], f.root, f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(f.marker));
  assert.match(result.stdout, /0 real error/);
});

test("typecheck rejects stale managed links even when readlink -f is unavailable", async () => {
  const f = typecheckFixture("new-fixture\n");
  const result = await run("bash", ["scripts/typecheck.sh"], f.root, f.env);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /linked to linked-fixture.*active install is new-fixture/);
  assert.equal(existsSync(f.marker), false, "mismatch must fail before running the compiler");
});

for (const pointer of [undefined, "", "bad/version\n"]) {
  test(`typecheck refuses an unverifiable managed version pointer: ${JSON.stringify(pointer)}`, async () => {
    const f = typecheckFixture(pointer);
    const result = await run("bash", ["scripts/typecheck.sh"], f.root, f.env);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot validate.*current-version/);
    assert.equal(existsSync(f.marker), false);
  });
}

test("typecheck does not report success when the compiler exits silently with an error", async () => {
  const f = typecheckFixture("linked-fixture", 9);
  const result = await run("bash", ["scripts/typecheck.sh"], f.root, f.env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tsc exited 9/);
});

function verifierFixture(script: string) {
  const root = tempDir("sigma-verifier-entry-");
  for (const dir of ["scripts", "runtime/sigma", "nested/caller", "tmp", "claims"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ["verify-test-temp-clean.ts", "test-process.ts"]) copyFileSync(join(sourceScripts, name), join(root, "scripts", name));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "runtime/sigma/tab-claims.ts"), "export function tabClaimsDir() { return process.env.FIXTURE_CLAIMS; }\n");
  writeFileSync(join(root, "scripts/test.sh"), script);
  const marker = join(root, "marker");
  const verify = (...args: string[]) => run(process.execPath, [join(root, "scripts/verify-test-temp-clean.ts"), ...args], join(root, "nested/caller"), {
    ...process.env, TMPDIR: join(root, "tmp"), PI_SIGMA_TMP_ROOT: join(root, "claims"), FIXTURE_CLAIMS: join(root, "claims"), FIXTURE_MARKER: marker,
  });
  return { root, marker, verify };
}

for (const status of [0, 7]) {
  test(`the real zero-leak verifier runs from a subdirectory and preserves suite status ${status}`, async () => {
    const { root, marker, verify } = verifierFixture(`printf '%s' "$PWD" > "$FIXTURE_MARKER"\nexit ${status}\n`);
    const result = await verify();
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(readFileSync(marker, "utf8"), root);
    assert.match(result.stdout, /new test temp directories leaked: 0/);
    assert.match(result.stdout, /new claim files left in .*: 0/);
  });
}

test("isolated verification catches nested runtime files without following links or deleting existing data", async () => {
  const { root, marker, verify } = verifierFixture(`set -eu
printf '%s' "$TMPDIR" > "$FIXTURE_MARKER"
mkdir -p "$TMPDIR/pi-sigma/state/session" "$TMPDIR/pi-sigma/pane"
touch "$TMPDIR/pi-sigma/state/session/task.json" "$TMPDIR/pi-sigma/pane/prompt.md"
ln -s "$FIXTURE_CLAIMS" "$TMPDIR/pi-sigma/link"
test "$PI_SIGMA_TMP_ROOT" = "$TMPDIR"
`);
  const sentinel = join(root, "claims", "existing.json");
  writeFileSync(sentinel, "existing");
  const result = await verify("--isolated");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /isolated runtime files left: 3/);
  assert.match(result.stderr, /leak detected/);
  assert.equal(existsSync(readFileSync(marker, "utf8")), false);
  assert.equal(readFileSync(sentinel, "utf8"), "existing");
});

test("the shell entry checks drift, then types, then forwards focused arguments without npm", async () => {
  const root = tempDir("sigma-shell-entry-");
  for (const dir of ["scripts", "bin", "test/job"]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(join(sourceScripts, "test.sh"), join(root, "scripts/test.sh"));
  const log = join(root, "calls");
  executable(join(root, "bin/node"), '#!/usr/bin/env bash\n{ printf node; printf "|%s" "$@"; printf "\\n"; } >> "$FIXTURE_LOG"\nif [ "$1" = scripts/generate-role-fallbacks.ts ]; then exit "${DRIFT_STATUS:-0}"; fi\n');
  executable(join(root, "bin/npm"), '#!/usr/bin/env bash\nprintf npm >> "$FIXTURE_LOG"\nexit 99\n');
  writeFileSync(join(root, "scripts/typecheck.sh"), 'printf "types\\n" >> "$FIXTURE_LOG"\n');
  writeFileSync(join(root, "test/one.test.ts"), "");
  writeFileSync(join(root, "test/job/two.test.ts"), "");
  const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, FIXTURE_LOG: log };
  const result = await run("bash", [join(root, "scripts/test.sh"), "test/a name.test.ts", "--test-name-pattern=focused words"], join(root, "test"), env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "node|scripts/generate-role-fallbacks.ts|--check", "types",
    "node|--import|./test/preload.ts|--test|--test-concurrency=1|test/a name.test.ts|--test-name-pattern=focused words",
  ]);
  writeFileSync(log, "");
  const failed = await run("bash", ["scripts/test.sh"], root, { ...env, DRIFT_STATUS: "3" });
  assert.equal(failed.status, 3);
  assert.equal(readFileSync(log, "utf8"), "node|scripts/generate-role-fallbacks.ts|--check\n", "drift must stop types and tests");
  writeFileSync(log, "");
  assert.equal((await run("bash", ["scripts/test.sh"], root, env)).status, 0);
  assert.match(readFileSync(log, "utf8"), /--test-concurrency=1\|test\/one\.test\.ts\|test\/job\/two\.test\.ts\n$/);
});
