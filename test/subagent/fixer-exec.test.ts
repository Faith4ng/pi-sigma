/**
 * The fixer `run` policy (D19). Assertable without the pi runtime on purpose:
 * the whole point of the split is that the judgment can be tested.
 */
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after } from "node:test";
import {
  buildRunEnvironment,
  readProcessStartTime,
  reapTracked,
  runHome,
  runTmp,
  runTool,
} from "../../runtime/modules/subagent/child/fixer-exec.ts";
import { capOutput, isWorkspaceScript, validateExecRequest } from "../../runtime/modules/subagent/child/exec-policy.ts";
import { tempDir, test } from "../temp-dir.ts";

const runScratch = mkdtempSync(join(tmpdir(), "pi-sigma-fixer-exec-home-test-"));
const originalScratchRoot = process.env.PI_SIGMA_SCRATCH_ROOT;
process.env.PI_SIGMA_SCRATCH_ROOT = runScratch;
after(() => {
  if (originalScratchRoot === undefined) delete process.env.PI_SIGMA_SCRATCH_ROOT;
  else process.env.PI_SIGMA_SCRATCH_ROOT = originalScratchRoot;
  rmSync(runScratch, { recursive: true, force: true });
});

async function executeNodeScript(
  workspace: string,
  script: string,
  timeoutSeconds = 10,
  options: { signal?: AbortSignal; onUpdate?: (update: any) => void } = {},
): Promise<any> {
  return (runTool as any).execute(
    "test-call",
    { command: ["node", script], timeoutSeconds },
    options.signal ?? new AbortController().signal,
    options.onUpdate,
    { cwd: workspace },
  );
}

const sleep = (milliseconds: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

async function waitForPidGone(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  assert.fail(`process ${pid} survived reclaim for ${timeoutMs}ms`);
}

async function waitForStartTime(pid: number): Promise<string> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const startTime = readProcessStartTime(pid);
    if (startTime) return startTime;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.fail(`process ${pid} never appeared in procfs`);
}

function restoreEnv(name: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

const cwd = "/home/oyxl/Projects/pi-sigma";
const ctx = { cwd };
const allow = (...command: string[]) => {
  const decision = validateExecRequest(command, ctx);
  assert.equal(decision.reason ?? "", "", `unexpected deny: ${decision.reason}`);
  assert.equal(decision.ok, true);
  return decision.argv!;
};
const deny = (command: string[]): string => {
  const decision = validateExecRequest(command, ctx);
  assert.equal(decision.ok, false, `expected a deny for ${command.join(" ")}`);
  return decision.reason ?? "";
};

test("verification verbs the fixer actually needs are allowed", () => {
  assert.deepEqual([...allow("npm", "test")], ["npm", "--ignore-scripts", "test"]);
  assert.deepEqual([...allow("npm", "run", "probe:pane")], ["npm", "--ignore-scripts", "run", "probe:pane"]);
  assert.deepEqual([...allow("npm", "test", "--", "--grep", "pane")], ["npm", "--ignore-scripts", "test", "--", "--grep", "pane"]);
  assert.deepEqual([...allow("node", "scripts/verify-pane-manager.ts")], ["node", "scripts/verify-pane-manager.ts"]);
  assert.deepEqual([...allow("git", "status", "--short")], ["git", "status", "--short"]);
  assert.deepEqual([...allow("git", "diff", "--stat")], ["git", "diff", "--stat"]);
  assert.deepEqual([...allow("herdr", "tab", "list", "--workspace", "wA")], ["herdr", "tab", "list", "--workspace", "wA"]);
  assert.deepEqual([...allow("herdr", "pane", "read", "--pane", "wA:p1")], ["herdr", "pane", "read", "--pane", "wA:p1"]);
  // 2026-09-10: `tab close` left the child allowlist. A child never owns teardown,
  // and a bare CLI close bypasses the claim fence in `runtime/sigma/herdr.ts` (the same
  // bypass the parent closed by routing its own calls through `closeTabViaCli()`).
  assert.match(deny(["herdr", "tab", "close", "wA:t9"]), /herdr tab "close" is not allowed/);
  // P1 widening (2026-09): workspace-defined scripts and pure-read queries.
  // Every npm allow now carries `--ignore-scripts` between `npm` and the
  // subcommand (2026-09 lifecycle-hook tightening): npm runs `pre*`/`post*`
  // hooks through a shell, so the raw form was arbitrary shell execution.
  assert.deepEqual([...allow("npm", "run", "build")], ["npm", "--ignore-scripts", "run", "build"]);
  assert.deepEqual([...allow("node", "src/gen.ts")], ["node", "src/gen.ts"]);
  assert.deepEqual([...allow("git", "diff", "--check")], ["git", "diff", "--check"]);
  assert.deepEqual([...allow("git", "diff", "--cached", "--stat")], ["git", "diff", "--cached", "--stat"]);
  assert.deepEqual([...allow("pkg-config", "--modversion", "qt6")], ["pkg-config", "--modversion", "qt6"]);
  assert.deepEqual([...allow("shellcheck", "scripts/x.sh")], ["shellcheck", "scripts/x.sh"]);
});

test("package installation stays denied; npm run needs a real script name", () => {
  assert.match(deny(["npm", "install", "left-pad"]), /not allowed/);
  assert.match(deny(["npm", "run"]), /needs a script name/);
  assert.match(deny(["npm", "run", "--foo"]), /script name/);
  assert.match(deny(["npm", "--prefix", "/etc", "test"]), /global flags/);
  assert.match(deny(["node", "-e", "process.exit(1)"]), /shell in disguise/);
  assert.match(deny(["node", "/etc/passwd.ts"]), /only run scripts under/);
  assert.match(deny(["node", "scripts/../../../outside/x.ts"]), /only run scripts under/);
  assert.match(deny(["node", "notes.txt"]), /\.ts\/\.js/);
});

test("git stays read-only and cannot be reconfigured per-invocation", () => {
  assert.match(deny(["git", "commit", "-m", "x"]), /read-only subcommands/);
  assert.match(deny(["git", "checkout", "."]), /read-only subcommands/);
  assert.match(deny(["git", "reset", "--hard"]), /read-only subcommands/);
  assert.match(deny(["git", "push", "origin", "main"]), /read-only subcommands/);
  assert.match(deny(["git", "-c", "core.pager=sh", "log"]), /not allowed/);
  assert.match(deny(["git", "--git-dir", "/etc", "status"]), /not allowed/);
  assert.match(deny(["git", "status", "--output=/tmp/x"]), /flag/);
});

test("git log count limits (-<n>, -n) pass as the read-only queries they are", () => {
  // The machine-found gap: `git log -1` was always allowed via the explicit
  // `-1` entry, but `-3`/`-n 3` were denied — read-only count limits the
  // public "read-only git" contract already promises.
  assert.deepEqual([...allow("git", "log", "--oneline", "-3")], ["git", "log", "--oneline", "-3"]);
  assert.deepEqual([...allow("git", "log", "-n", "3")], ["git", "log", "-n", "3"]);
  assert.deepEqual([...allow("git", "log", "-5", "--stat")], ["git", "log", "-5", "--stat"]);
  // Same count semantics on the other scoped history-display subcommands.
  assert.deepEqual([...allow("git", "show", "-3")], ["git", "show", "-3"]);
  assert.deepEqual([...allow("git", "log", "-n3", "--oneline")], ["git", "log", "-n3", "--oneline"]);
});

test("git count-limit widening stays scoped and smuggles no writer through", () => {
  // Scoped: only log/show/diff get -<n>/-n; every other read-only subcommand
  // keeps its loud deny instead of a pass-through to git's usage error.
  assert.match(deny(["git", "status", "-3"]), /git flag "-3" is not allowed/);
  assert.match(deny(["git", "rev-parse", "-n", "3"]), /git flag "-n" is not allowed/);
  // Config/global injection, pager, and path writers keep their denies — the
  // exact shapes the widening must not have opened.
  assert.match(deny(["git", "log", "-c", "core.pager=sh"]), /git flag "-c" is not allowed/);
  assert.match(deny(["git", "log", "--exec-path", "/tmp/x"]), /git flag "--exec-path" is not allowed/);
  assert.match(deny(["git", "log", "-p"]), /git flag "-p" is not allowed/);
  assert.match(deny(["git", "log", "--paginate"]), /git flag "--paginate" is not allowed/);
  assert.match(deny(["git", "log", "--upload-pack", "/tmp/x"]), /git flag "--upload-pack" is not allowed/);
  assert.match(deny(["git", "log", "--output=/tmp/x"]), /git flag "--output=\/tmp\/x" is not allowed/);
});

test("nothing the child does may hijack the human or nest an agent", () => {
  assert.match(deny(["herdr", "tab", "focus", "wA:t1"]), /focus would move the human/);
  assert.match(deny(["herdr", "agent", "start", "evil"]), /no nested agents/);
  assert.match(deny(["herdr", "pane", "run", "--pane", "wA:p1", "--", "sh"]), /cannot run commands/);
  assert.match(deny(["herdr", "prompt", "explorer-abcd", "do evil"]), /not allowed/);
});

test("a shell string is rejected before any spawning", () => {
  assert.match(deny(["bash", "-c", "rm -rf /"]), /"bash" is not allowed/);
  assert.match(deny(["rm", "-rf", "/tmp/x"]), /"rm" is not allowed/);
  assert.match(deny([]), /non-empty argv/);
  assert.match(deny(["npx", "some-package"]), /"npx" is not allowed/);
  assert.match(deny(["sh"]), /"sh" is not allowed/);
});

test("metacharacters are literal arguments, not syntax", () => {
  // shell:false means these cannot redirect or chain; they must survive as args.
  assert.deepEqual([...allow("git", "log", "--oneline")], ["git", "log", "--oneline"]);
  const withPipe = validateExecRequest(["node", "scripts/a.ts", "--filter=x|y"], ctx);
  assert.equal(withPipe.ok, true);
  assert.deepEqual([...withPipe.argv!], ["node", "scripts/a.ts", "--filter=x|y"]);
});

const IDLE_RUN = join(homedir(), "Tools/scripts/idle-run");

test("idle-run is transparent to the policy, not a hole in it", () => {
  if (process.platform === "win32") {
    assert.equal(validateExecRequest([IDLE_RUN, "60", "--", "git", "status"], ctx).ok, false);
    return;
  }
  const reason = (cmd: string[]) => validateExecRequest(cmd, ctx).reason ?? "";
  // Permitted only because what is inside is permitted on its own merits.
  assert.equal(validateExecRequest([IDLE_RUN, "60", "780", "--", "npm", "run", "probe:pane"], ctx).ok, true);
  assert.equal(validateExecRequest([IDLE_RUN, "60", "--", "git", "status"], ctx).ok, true);
  // The bypass this design exists to stop: idle-run ends in `setsid "$@"`.
  assert.match(reason([IDLE_RUN, "60", "780", "--", "rm", "-rf", "/tmp/x"]), /"rm" is not allowed/);
  assert.match(reason([IDLE_RUN, "60", "780", "--", "node", "-e", "process.exit(1)"]), /shell in disguise/);
  assert.match(reason([IDLE_RUN, "60", "780", "--", "bash", "-c", "echo hi"]), /"bash" is not allowed/);
  // Malformed shapes are refused rather than guessed at.
  assert.match(reason([IDLE_RUN, "soon", "--", "npm", "test"]), /positive integer/);
  assert.match(reason([IDLE_RUN, "60", "npm", "test"]), /expected `--`/);
  assert.match(reason([IDLE_RUN, "60", "780", "--"]), /no command after/);
  assert.match(reason([IDLE_RUN, "60", "--", IDLE_RUN, "60", "--", "npm", "test"]), /nesting/);
  // Matching is on the resolved path: another file with the same name is still an
  // unknown program, so the wrapper cannot be adopted by renaming something.
  assert.match(reason(["/tmp/idle-run", "60", "--", "npm", "test"]), /is not allowed/);
  // And `..` segments cannot dress a different file up as the wrapper.
  assert.equal(validateExecRequest([`/tmp/..${IDLE_RUN}`, "60", "--", "npm", "test"], ctx).ok, true);
});

test("node scripts may live anywhere inside the workspace, never outside it", () => {
  assert.equal(isWorkspaceScript("scripts/x.ts", cwd), true);
  assert.equal(isWorkspaceScript(`${cwd}/scripts/nested/x.ts`, cwd), true);
  assert.equal(isWorkspaceScript("src/x.ts", cwd), true); // P1: no more scripts/-only rule
  assert.equal(isWorkspaceScript(`${cwd}/tools/build.ts`, cwd), true);
  // `..` is fine while it stays inside the workspace…
  assert.equal(isWorkspaceScript(`${cwd}/scripts/../runtime/main.ts`, cwd), true);
  // …and refused the moment it resolves outside.
  assert.equal(isWorkspaceScript(`${cwd}/scripts/../../../outside/x.ts`, cwd), false);
  assert.equal(isWorkspaceScript("/tmp/elsewhere/x.ts", cwd), false);
});

test("workspace scripts must stay in the project through directory links in both directions", () => {
  const root = tempDir("sigma-script-links-");
  const workspace = join(root, "project"), outside = join(root, "outside");
  mkdirSync(workspace);
  mkdirSync(outside);
  const kind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(outside, join(workspace, "out"), kind);
  symlinkSync(workspace, join(root, "back"), kind);
  symlinkSync(join(outside, "missing"), join(workspace, "dangling"), kind);
  assert.equal(isWorkspaceScript("out/file.ts", workspace), false);
  assert.equal(isWorkspaceScript("dangling/file.ts", workspace), false);
  assert.equal(isWorkspaceScript("../back/file.ts", workspace), false);
  assert.equal(isWorkspaceScript("local/file.ts", workspace), true);
});

test("output is capped with the tail preserved (that is where errors live)", () => {
  const capped = capOutput("x".repeat(50_000), 1000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length < 1200);
  assert.match(capped.text, /chars elided/);
  assert.ok(capped.text.endsWith("x".repeat(400)));
  assert.equal(capOutput("short").truncated, false);
});

test("run env drops parent secrets and installs a private scratch HOME", async () => {
  const workspace = tempDir("pi-sigma-run-env-");
  const script = join(workspace, "print-env.js");
  writeFileSync(script, `
    import { homedir, tmpdir } from "node:os";
    console.log(JSON.stringify({
      key: process.env.OPENCODE_API_KEY,
      session: process.env.PI_SESSION_FILE,
      ssh: process.env.SSH_AUTH_SOCK,
      home: process.env.HOME,
      tilde: homedir(),
      tmp: process.env.TMPDIR,
      systemTmp: tmpdir(), profile: process.env.USERPROFILE,
      path: process.env.PATH, local: process.env.LOCALAPPDATA,
      cache: process.env.npm_config_cache,
      gitGlobal: process.env.GIT_CONFIG_GLOBAL,
      gitSystem: process.env.GIT_CONFIG_NOSYSTEM,
      gitPrompt: process.env.GIT_TERMINAL_PROMPT,
      npmNotifier: process.env.npm_config_update_notifier,
    }));
  `);
  const previous = new Map(["OPENCODE_API_KEY", "PI_SESSION_FILE", "SSH_AUTH_SOCK"].map((name) => [name, process.env[name]]));
  process.env.OPENCODE_API_KEY = "leak";
  process.env.PI_SESSION_FILE = "/x";
  process.env.SSH_AUTH_SOCK = "/x";
  try {
    const result = await executeNodeScript(workspace, script);
    assert.equal(result.details.status, "passed");
    const childEnv = JSON.parse(result.content[0].text.split("# stdout\n")[1]);
    const home = runHome();
    assert.equal(childEnv.key, undefined);
    assert.equal(childEnv.session, undefined);
    assert.equal(childEnv.ssh, undefined);
    assert.equal(childEnv.home, home);
    assert.equal(childEnv.tilde, home);
    assert.notEqual(home, homedir());
    assert.equal(childEnv.tmp, runTmp(home));
    // TMPDIR must not live inside HOME: safeTempRoot() refuses a temp root
    // nested in homedir(), which would break this repo's own suite.
    assert.notEqual(runTmp(home), home);
    assert.equal(runTmp(home).startsWith(`${home}/`), false);
    assert.equal(childEnv.cache, join(home, ".npm"));
    assert.equal(childEnv.gitGlobal, devNull);
    assert.equal(childEnv.gitSystem, "1");
    assert.equal(childEnv.gitPrompt, "0");
    assert.equal(childEnv.npmNotifier, "false");
    if (process.platform === "win32") {
      assert.equal(childEnv.systemTmp, runTmp(home));
      assert.equal(childEnv.profile, home);
      assert.equal(childEnv.path, process.env.PATH);
      assert.equal(childEnv.local, join(home, "AppData", "Local"));
      return;
    }
    for (const directory of [home, runTmp(home), join(home, ".npm")]) {
      assert.equal(statSync(directory).mode & 0o777, 0o700);
    }
  } finally {
    for (const [name, value] of previous) restoreEnv(name, value);
  }
});

test("herdr's socket is forwarded to herdr invocations only", () => {
  // Measured 2026-09-10: without this, every allowlisted herdr read dies with
  // `server_not_running` because the client resolves the socket under the
  // sandbox HOME. Scoped to the herdr program so no repo script inherits it.
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/tmp/herdr-test.sock";
  try {
    assert.equal(buildRunEnvironment(undefined, "herdr").HERDR_SOCKET_PATH, "/tmp/herdr-test.sock");
    assert.equal(buildRunEnvironment(undefined, "npm").HERDR_SOCKET_PATH, undefined);
    assert.equal(buildRunEnvironment(undefined, "node").HERDR_SOCKET_PATH, undefined);
    assert.equal(buildRunEnvironment().HERDR_SOCKET_PATH, undefined);
  } finally {
    restoreEnv("HERDR_SOCKET_PATH", previousSocket);
  }

  // No socket in the parent environment: nothing to forward, nothing to break.
  const previousAbsent = process.env.HERDR_SOCKET_PATH;
  delete process.env.HERDR_SOCKET_PATH;
  try {
    assert.equal(buildRunEnvironment(undefined, "herdr").HERDR_SOCKET_PATH, undefined);
  } finally {
    restoreEnv("HERDR_SOCKET_PATH", previousAbsent);
  }
});

test("PI_SIGMA_RUN_ENV_ALLOW passes a present benign variable", () => {
  const previousAllow = process.env.PI_SIGMA_RUN_ENV_ALLOW;
  const previousBenign = process.env.PROJECT_FIXTURE_MODE;
  process.env.PROJECT_FIXTURE_MODE = "enabled";
  process.env.PI_SIGMA_RUN_ENV_ALLOW = '["PROJECT_FIXTURE_MODE"]';
  try {
    assert.equal(buildRunEnvironment().PROJECT_FIXTURE_MODE, "enabled");
  } finally {
    restoreEnv("PI_SIGMA_RUN_ENV_ALLOW", previousAllow);
    restoreEnv("PROJECT_FIXTURE_MODE", previousBenign);
  }
});

test("PI_SIGMA_RUN_ENV_ALLOW refuses credential-looking names", () => {
  const previousAllow = process.env.PI_SIGMA_RUN_ENV_ALLOW;
  const previousToken = process.env.PROJECT_AUTH_TOKEN;
  process.env.PROJECT_AUTH_TOKEN = "secret";
  process.env.PI_SIGMA_RUN_ENV_ALLOW = '["PROJECT_AUTH_TOKEN"]';
  try {
    assert.throws(() => buildRunEnvironment(), (error: Error) =>
      error.name === "WorkspacePolicyError" && /credential-like.*PROJECT_AUTH_TOKEN/.test(error.message));
  } finally {
    restoreEnv("PI_SIGMA_RUN_ENV_ALLOW", previousAllow);
    restoreEnv("PROJECT_AUTH_TOKEN", previousToken);
  }
});

test("malformed PI_SIGMA_RUN_ENV_ALLOW throws WorkspacePolicyError", () => {
  const previous = process.env.PI_SIGMA_RUN_ENV_ALLOW;
  try {
    process.env.PI_SIGMA_RUN_ENV_ALLOW = "{bad json";
    assert.throws(() => buildRunEnvironment(), (error: Error) =>
      error.name === "WorkspacePolicyError" && /invalid JSON/.test(error.message));
    process.env.PI_SIGMA_RUN_ENV_ALLOW = '"not an array"';
    assert.throws(() => buildRunEnvironment(), (error: Error) =>
      error.name === "WorkspacePolicyError" && /JSON array/.test(error.message));
    process.env.PI_SIGMA_RUN_ENV_ALLOW = "[3]";
    assert.throws(() => buildRunEnvironment(), (error: Error) =>
      error.name === "WorkspacePolicyError" && /non-empty string/.test(error.message));
  } finally {
    restoreEnv("PI_SIGMA_RUN_ENV_ALLOW", previous);
  }
});

test("run tool returns a blocked result for malformed PI_SIGMA_RUN_ENV_ALLOW", async () => {
  const workspace = tempDir("pi-sigma-run-env-block-");
  const script = join(workspace, "never-runs.js");
  writeFileSync(script, "throw new Error('must not spawn');\n");
  const previous = process.env.PI_SIGMA_RUN_ENV_ALLOW;
  process.env.PI_SIGMA_RUN_ENV_ALLOW = "{bad json";
  try {
    const result = await executeNodeScript(workspace, script);
    assert.equal(result.details.status, "blocked");
    assert.match(result.details.reason, /PI_SIGMA_RUN_ENV_ALLOW is invalid JSON/);
    assert.match(result.content[0].text, /^Pi Sigma blocked this command: PI_SIGMA_RUN_ENV_ALLOW is invalid JSON/);
    assert.deepEqual(result.details.requested, ["node", script]);
  } finally {
    restoreEnv("PI_SIGMA_RUN_ENV_ALLOW", previous);
  }
});

test("run always selects the package npm guard, never a legacy wrapper or an unguarded fallback", async () => {
  const root = tempDir("sigma-gate-npm-");
  // Only this inert npm fixture is on PATH. It reports argv instead of running a script.
  writeFileSync(join(root, "npm"), `#!${process.execPath}
const args = process.argv.slice(2);
console.log(args.join(" ") === "--ignore-scripts config get script-shell" ? "sh" : JSON.stringify(args));
`, { mode: 0o700 });
  writeFileSync(join(root, "sh"), "# fixture, not executed\n", { mode: 0o700 });
  const previousPath = process.env.PATH;
  const previousGate = process.env.PI_SIGMA_PI_GATE_NPM_SHELL;
  try {
    process.env.PATH = root;
    process.env.PI_SIGMA_PI_GATE_NPM_SHELL = join(root, "legacy.sh");
    const command = ["npm", "run", "verify", "--", "two words"];
    const result = await runTool.execute("fixture", { command }, undefined, undefined, { cwd: root } as never);
    if (process.platform === "win32") {
      assert.equal(result.details.status, "blocked");
      assert.match(result.details.reason!, /POSIX.*Linux/);
      return;
    }
    assert.equal(result.details.status, "passed");
    const wrapper = join(import.meta.dirname, "../../runtime/modules/gate/npm-script-shell.sh");
    const output = result.content[0];
    assert.ok(output.type === "text" && output.text.includes(JSON.stringify([
      `--script-shell=${wrapper}`, "--ignore-scripts", "run", "verify", "--", "two words",
    ])));
  } finally {
    restoreEnv("PATH", previousPath);
    restoreEnv("PI_SIGMA_PI_GATE_NPM_SHELL", previousGate);
  }
});

test("real npm skips hooks, forwards literal arguments and checks the entire script before execution", async (t) => {
  if (process.platform !== "linux") return t.skip("Guarded npm requires Linux");
  const root = tempDir("sigma-npm-验证 #");
  const record = join(root, "calls.jsonl");
  writeFileSync(join(root, "record.cjs"), `
    require("node:fs").appendFileSync("calls.jsonl", JSON.stringify(process.argv.slice(2)) + "\\n");
  `);
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sigma-npm-fixture", private: true,
    scripts: {
      pretest: "node record.cjs pre", test: "node record.cjs test", posttest: "node record.cjs post",
      preverify: "node record.cjs pre", verify: "node record.cjs verify", postverify: "node record.cjs post",
      // Even without the guard both commands are inert outside this fixture.
      refused: 'node record.cjs unexpected && env -S "node record.cjs unexpected"',
    },
  }));
  const run = (...args: string[]) => runTool.execute("fixture", {
    command: ["npm", ...args], timeoutSeconds: 15,
  }, undefined, undefined, { cwd: root } as never);
  const argument = "中文 # 'two words' & literal";
  for (const args of [["test"], ["run", "verify"]]) {
    const result = await run(...args, "--", argument);
    assert.equal(result.details.status, "passed", JSON.stringify(result.content));
  }
  const refused = await run("run", "refused");
  assert.equal(refused.details.status, "failed");
  assert.equal(refused.details.exitCode, 126);
  assert.match(JSON.stringify(refused.content), /pi-gate blocked env split-string/);
  assert.deepEqual(readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)), [
    ["test", argument], ["verify", argument],
  ]);
});

test("reapTracked skips a reused pid whose start time no longer matches", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups and /proc");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  assert.ok(child.pid);
  const startTime = await waitForStartTime(child.pid);
  try {
    reapTracked([{ pid: child.pid, startTime: `${startTime}-stale` }], "SIGTERM");
    assert.doesNotThrow(() => process.kill(child.pid!, 0));
  } finally {
    const closed = new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));
    child.kill("SIGKILL");
    await closed;
  }
});

test("reapTracked signals a pid whose start time still matches", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups and /proc");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  assert.ok(child.pid);
  const startTime = await waitForStartTime(child.pid);
  const closed = new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));
  reapTracked([{ pid: child.pid, startTime }], "SIGTERM");
  await closed;
  await waitForPidGone(child.pid);
});

test("reapTracked never signals when the recorded child identity cannot be verified", () => {
  const signalled: number[] = [];
  reapTracked([{ pid: 100, startTime: "5" }, { pid: 200, startTime: "6" }], "SIGKILL", {
    readStartTime(pid) {
      if (pid === 100) throw new Error("inaccessible");
      return undefined;
    },
    kill(pid) { signalled.push(pid); },
  });
  assert.deepEqual(signalled, []);
});

test("run streams cumulative partial snapshots and labels quiet elapsed status", async () => {
  const workspace = tempDir("pi-sigma-run-progress-");
  const script = join(workspace, "progress.js");
  writeFileSync(script, `
    process.stdout.write("first\\n");
    setTimeout(() => process.stdout.write("second\\n"), 500);
    setTimeout(() => process.exit(0), 850);
  `);
  const updates: any[] = [];
  const result = await executeNodeScript(workspace, script, 5, { onUpdate: (update) => updates.push(update) });
  assert.equal(result.details.status, "passed");
  assert.ok(updates.length >= 3, "startup and throttled partial updates are emitted");
  assert.ok(updates.every((update) => update.details.status === "running"));
  const firstOnly = updates.find((update) => /first/.test(update.content[0].text) && !/second/.test(update.content[0].text));
  const cumulative = updates.find((update) => /first/.test(update.content[0].text) && /second/.test(update.content[0].text));
  assert.ok(firstOnly, "a close-preceding partial includes the first output");
  assert.ok(cumulative, "later partial is a cumulative snapshot, not a second-output delta");

  const quietScript = join(workspace, "quiet.js");
  writeFileSync(quietScript, "setTimeout(() => process.exit(0), 800);\n");
  const quietUpdates: any[] = [];
  await executeNodeScript(workspace, quietScript, 5, { onUpdate: (update) => quietUpdates.push(update) });
  assert.ok(quietUpdates.length >= 2, "quiet process receives periodic status updates");
  assert.ok(quietUpdates.every((update) => /status=running elapsed=/.test(update.content[0].text)));
  assert.ok(quietUpdates.some((update) => /no output yet \(process is still running\)/.test(update.content[0].text)));
});

test("run bounds large output and decodes UTF-8 across chunks", async () => {
  const workspace = tempDir("pi-sigma-run-output-");
  const huge = join(workspace, "huge.js");
  writeFileSync(huge, "process.stdout.write('x'.repeat(100000) + 'TAIL');\n");
  const largeResult = await executeNodeScript(workspace, huge);
  assert.equal(largeResult.details.status, "passed");
  assert.equal(largeResult.details.truncated, true);
  assert.match(largeResult.content[0].text, /chars elided/);
  assert.match(largeResult.content[0].text, /TAIL/);
  assert.ok(largeResult.content[0].text.length < 21_000, "rendered output remains bounded");

  const utf8 = join(workspace, "utf8.js");
  writeFileSync(utf8, `
    process.stdout.write(Buffer.from([0xe2]));
    setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xac, 0x0a])), 350);
    setTimeout(() => process.exit(0), 650);
  `);
  const updates: any[] = [];
  const utf8Result = await executeNodeScript(workspace, utf8, 5, { onUpdate: (update) => updates.push(update) });
  assert.match(utf8Result.content[0].text, /€/);
  assert.doesNotMatch(utf8Result.content[0].text, /�/);
  assert.ok(updates.some((update) => /€/.test(update.content[0].text)));
  assert.ok(updates.every((update) => !/�/.test(update.content[0].text)));
});

test("timeout and abort settle once and stop partial updates", async () => {
  const workspace = tempDir("pi-sigma-run-stop-updates-");
  const script = join(workspace, "wait.js");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");

  const timeoutUpdates: any[] = [];
  const timeoutResult = await executeNodeScript(workspace, script, 1, { onUpdate: (update) => timeoutUpdates.push(update) });
  assert.equal(timeoutResult.details.status, "timeout");
  const timeoutCount = timeoutUpdates.length;
  await sleep(600);
  assert.equal(timeoutUpdates.length, timeoutCount, "timeout clears the progress timer");

  const controller = new AbortController();
  const abortUpdates: any[] = [];
  const abortResultPromise = executeNodeScript(workspace, script, 5, {
    signal: controller.signal,
    onUpdate: (update) => {
      abortUpdates.push(update);
      if (abortUpdates.length === 2) controller.abort();
    },
  });
  const abortResult = await abortResultPromise;
  assert.equal(abortResult.details.status, "aborted");
  const abortCount = abortUpdates.length;
  await sleep(600);
  assert.equal(abortUpdates.length, abortCount, "abort clears the progress timer");
});

test("timeout reclaims a detached grandchild process", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups and /proc");
  const workspace = tempDir("pi-sigma-run-timeout-");
  const pidFile = join(workspace, "grandchild.pid");
  const script = join(workspace, "timeout-tree.js");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);
  `);
  const result = await executeNodeScript(workspace, script, 1);
  assert.equal(result.details.status, "timeout");
  assert.equal(existsSync(pidFile), true);
  await waitForPidGone(Number(readFileSync(pidFile, "utf8")));
});

test("a normally-exiting command leaves no surviving background process", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups and /proc");
  const workspace = tempDir("pi-sigma-run-close-");
  const pidFile = join(workspace, "background.pid");
  const script = join(workspace, "background.js");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const background = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    background.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(background.pid));
  `);
  const result = await executeNodeScript(workspace, script);
  assert.equal(result.details.status, "passed");
  await waitForPidGone(Number(readFileSync(pidFile, "utf8")));
});

test("inherited output pipes cannot turn a successful command into a timeout", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups and /proc");
  const workspace = tempDir("pi-sigma-run-pipes-");
  const script = join(workspace, "pipes.js");
  writeFileSync(script, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], { stdio: "inherit" });
    child.unref();
    console.log("background=" + child.pid);
    console.log("last output");
  `);
  const result = await executeNodeScript(workspace, script, 2);
  const output = result.content[0].text;
  assert.match(output, /background=\d+\nlast output/);
  await waitForPidGone(Number(/background=(\d+)/.exec(output)![1]));
  assert.equal(result.details.exitCode, 0);
  assert.equal(result.details.status, "passed");
});

test("abort remains the stop reason if a TERM-resistant process outlasts its command deadline", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups");
  const workspace = tempDir("pi-sigma-run-grace-");
  const script = join(workspace, "resistant.js");
  writeFileSync(script, `
    process.on("SIGTERM", () => console.log("received TERM"));
    console.log("ready to cancel");
    setTimeout(() => process.exit(1), 9000);
  `);
  const controller = new AbortController();
  const result = await executeNodeScript(workspace, script, 3, {
    signal: controller.signal,
    onUpdate(update) {
      if (update.content[0].text.includes("ready to cancel")) controller.abort();
    },
  });
  assert.equal(result.details.status, "aborted");
  assert.equal(result.details.timedOut, false);
  assert.equal(result.details.signal, "SIGKILL");
  assert.equal(result.content[0].text.match(/received TERM/g)?.length, 1);
});

test("a recycled leader PID prevents delayed group signals and stuck pipes are bounded", async (t) => {
  if (process.platform !== "linux") return t.skip("Requires Linux process groups");
  const workspace = tempDir("pi-sigma-run-reuse-");
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000, exitCode: null as number | null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough(),
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(childProcess, "spawn", () => child);
  // A successful zero-signal probe *after* exit means a different owner.
  const kill = t.mock.method(process, "kill", () => true);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = executeNodeScript(workspace, "fixture.js", 1);
  child.stdout.write("partial output");
  t.mock.timers.tick(1_000);
  child.exitCode = 0;
  child.emit("exit", 0, null);
  t.mock.timers.tick(6_500);
  assert.equal(child.stdout.destroyed && child.stderr.destroyed, true);
  child.emit("close", 0, null);
  const finished = await result;
  assert.equal(finished.details.status, "timeout");
  assert.equal(finished.details.truncated, true);
  assert.match(finished.content[0].text, /partial output[\s\S]*output truncated/);
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[-child.pid, "SIGTERM"], [child.pid, 0]]);
});
