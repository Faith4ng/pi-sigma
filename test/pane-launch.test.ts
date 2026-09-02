/**
 * D21/D22: the child must start by transcript path (that is where pi's native
 * parent link lives) and the typed command must survive the pane's shell
 * byte-for-byte. Both were learned the expensive way.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildPaneChildArgs, paneLaunchMode, paneRunCommand, shellQuote } from "../runtime/pane-runner.ts";
import type { ChildRunOptions } from "../runtime/types.ts";

const base = {
  role: "explorer",
  sessionId: "85c8b9c2-7809-4038-bcf1-eaa7b507563f",
  sessionDir: "/tmp/sessions",
  name: "explorer: 只回复一行 PONG，别用工具",
  parentSessionPath: "/tmp/parent.jsonl",
} as ChildRunOptions;

test("shellQuote only quotes what the shell would reinterpret", () => {
  assert.equal(shellQuote("npm"), "npm");
  assert.equal(shellQuote("/a/b-c.ts"), "/a/b-c.ts");
  assert.equal(shellQuote("PI_SIGMA=1"), "PI_SIGMA=1");
  assert.equal(shellQuote(""), "''");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("a'b c"), `'a'"'"'b c'`);
  assert.equal(shellQuote("x; rm -rf /"), "'x; rm -rf /'");
  assert.equal(shellQuote("$(whoami)"), "'$(whoami)'");
  assert.equal(shellQuote("it's"), `'it'"'"'s'`);
});

test("the pane command round-trips every argument through a real shell", () => {
  const args = ["--no-extensions", "--session", "/tmp/a b/c;d.jsonl", "--name", base.name, "-e", "/x/it's.ts"];
  const command = paneRunCommand(args, "pi");
  // `eval set --` word-splits exactly like the pane's shell, without running pi.
  // The command text arrives as $1, so nothing here is interpolated twice.
  const probe = spawnSync(
    "bash",
    ["-c", 'eval "set -- $1"; for a in "$@"; do printf "%s\\n" "$a"; done', "_unused", command],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(probe.stdout.split("\n").filter((line) => line !== ""), ["pi", ...args]);
});

test("pane run is the default and the kill switch still reaches agent start", () => {
  assert.equal(paneLaunchMode({}), "run");
  assert.equal(paneLaunchMode({ PI_SIGMA_PANE_LAUNCH: "  RUN  " }), "run");
  assert.equal(paneLaunchMode({ PI_SIGMA_PANE_LAUNCH: "junk" }), "run");
  assert.equal(paneLaunchMode({ PI_SIGMA_PANE_LAUNCH: "start" }), "start");
  assert.equal(paneLaunchMode({ PI_SIGMA_PANE_LAUNCH: "agent" }), "start");
});

test("a pre-written transcript means we never launch by --session-id", () => {
  const args = buildPaneChildArgs({ ...base, sessionLaunchPath: "/tmp/sessions/x.jsonl" }, "/agent", "/src");
  assert.deepEqual(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2), ["--session", "/tmp/sessions/x.jsonl"]);
  assert.equal(args.includes("--session-id"), false);
});

test("without a transcript path we fall back to naming a fresh session", () => {
  const args = buildPaneChildArgs(base, "/agent", "/src");
  assert.equal(args.includes("--session"), false);
  assert.deepEqual(args.slice(args.indexOf("--session-id"), args.indexOf("--session-id") + 2), ["--session-id", base.sessionId]);
});
