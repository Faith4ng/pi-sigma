/**
 * The fixer `run` policy (D19). Assertable without the pi runtime on purpose:
 * the whole point of the split is that the judgment can be tested.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { capOutput, isWorkspaceScript, validateExecRequest } from "../runtime/child/exec-policy.ts";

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
  assert.deepEqual([...allow("npm", "test")], ["npm", "test"]);
  assert.deepEqual([...allow("npm", "run", "probe:pane")], ["npm", "run", "probe:pane"]);
  assert.deepEqual([...allow("npm", "test", "--", "--grep", "pane")], ["npm", "test", "--", "--grep", "pane"]);
  assert.deepEqual([...allow("node", "scripts/verify-pane-manager.ts")], ["node", "scripts/verify-pane-manager.ts"]);
  assert.deepEqual([...allow("git", "status", "--short")], ["git", "status", "--short"]);
  assert.deepEqual([...allow("git", "diff", "--stat")], ["git", "diff", "--stat"]);
  assert.deepEqual([...allow("herdr", "tab", "list", "--workspace", "wA")], ["herdr", "tab", "list", "--workspace", "wA"]);
  assert.deepEqual([...allow("herdr", "pane", "read", "--pane", "wA:p1")], ["herdr", "pane", "read", "--pane", "wA:p1"]);
  assert.deepEqual([...allow("herdr", "tab", "close", "wA:t9")], ["herdr", "tab", "close", "wA:t9"]);
  // P1 widening (2026-09): workspace-defined scripts and pure-read queries.
  assert.deepEqual([...allow("npm", "run", "build")], ["npm", "run", "build"]);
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

const IDLE_RUN = "/home/oyxl/Tools/scripts/idle-run";

test("idle-run is transparent to the policy, not a hole in it", () => {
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
  assert.equal(validateExecRequest(["/tmp/../home/oyxl/Tools/scripts/idle-run", "60", "--", "npm", "test"], ctx).ok, true);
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

test("output is capped with the tail preserved (that is where errors live)", () => {
  const capped = capOutput("x".repeat(50_000), 1000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length < 1200);
  assert.match(capped.text, /chars elided/);
  assert.ok(capped.text.endsWith("x".repeat(400)));
  assert.equal(capOutput("short").truncated, false);
});
