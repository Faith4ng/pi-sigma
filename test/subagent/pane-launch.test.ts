/**
 * D21/D22: the child must start by transcript path (that is where pi's native
 * parent link lives) and the typed command must survive the pane's shell
 * byte-for-byte. Both were learned the expensive way.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { executableOnPath } from "../../runtime/sigma/command.ts";
import { buildPaneChildArgs, paneLaunchMode, paneRunCommand, shellQuote, readinessSnapshot, stableIdleRun, IDLE_STABLE_SAMPLES } from "../../runtime/modules/subagent/pane-runner.ts";
import type { ChildRunOptions } from "../../runtime/modules/subagent/types.ts";

const base = {
  role: "explorer",
  taskId: "1f0e7b8c-2d3a-4e5f-9a0b-1c2d3e4f5a6b",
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
  const args = ["--no-extensions", "--session", "/tmp/a b/c;d.jsonl", "--name", base.name, "-e", "/x/it's.ts",
    "", "‘test’‚‛", "x$(echo expanded)", "C:\\一个 路径\\", "a|b", "a`b", "a\"b"];
  const command = paneRunCommand(args, "Invoke-Fixture");
  if (process.platform === "win32") {
    const shells = ["pwsh", "powershell"].map(name => executableOnPath(name)).filter(Boolean);
    assert.ok(shells.length, "PowerShell is required for the Windows pane launcher");
    for (const shell of shells) {
      const probe = spawnSync(shell, [
        "-NoProfile", "-NonInteractive", "-Command",
        `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\nfunction Invoke-Fixture { ConvertTo-Json -InputObject @($args) -Compress }\n${command}`,
      ], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
      assert.ifError(probe.error);
      assert.equal(probe.status, 0, `${shell} ${probe.stderr}`);
      assert.deepEqual(JSON.parse(probe.stdout), args, shell);
    }
    return;
  }
  // `eval set --` word-splits exactly like the pane's shell, without running pi.
  // The command text arrives as $1, so nothing here is interpolated twice.
  const probe = spawnSync(
    "bash",
    ["-c", 'eval "set -- $1"; for a in "$@"; do printf "%s\\n" "$a"; done', "_unused", command],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(probe.stdout.split("\n").slice(0, -1), ["Invoke-Fixture", ...args]);
});

test("no control characters can become keystrokes or extra commands in the pane", () => {
  for (const control of ["\n", "\r", "\t", "\x1b", "\x00", "\u2028", "\u2029"]) {
    assert.throws(() => paneRunCommand([`name${control}exit`], "pi"), /Invalid pane/);
    assert.throws(() => paneRunCommand([], `pi${control}exit`), /Invalid pane/);
  }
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

// D21/D17 readiness rule: a resting frame is not the same as an acceptable one.
test("readiness needs consecutive idle frames, not one", () => {
  assert.equal(stableIdleRun([]), false);
  assert.equal(stableIdleRun(["idle"]), false);
  assert.equal(stableIdleRun(["unknown", "idle"]), false);
  assert.equal(stableIdleRun(["unknown", "idle", "idle"]), true);
  assert.equal(stableIdleRun(["idle", "working", "idle"]), false);
  assert.equal(stableIdleRun(["idle", "idle", "idle"]), true);
  assert.equal(stableIdleRun(["idle", undefined, "idle"]), false);
  assert.equal(stableIdleRun(["idle", "idle"], 1), true);
  assert.equal(stableIdleRun(["idle"], 0), true);
  assert.equal(IDLE_STABLE_SAMPLES, 2);
});

test("the readiness snapshot names every field we depend on", () => {
  assert.equal(readinessSnapshot(null), "no agent record");
  const line = readinessSnapshot({ agent_status: "idle", interactive_ready: true, terminal_title: "pi", agent_session: { value: "/tmp/x.jsonl" } } as never);
  for (const part of ["status=idle", "interactive_ready=true", 'title="pi"', "session=/tmp/x.jsonl"]) {
    assert.ok(line.includes(part), `snapshot missing ${part}: ${line}`);
  }
  // Unset fields must print as unset, never as a plausible-looking blank.
  assert.equal(readinessSnapshot({} as never), 'status=unknown interactive_ready=unset title="" session=none');
});

test("a stable signal still satisfies the rule after transition dedup", () => {
  // The integration bug this guards: the poller keeps a deduplicated
  // transition list *and* a raw sample list. Passing the deduped one to
  // stableIdleRun makes a genuinely stable `idle` unsatisfiable, because it
  // collapses to a single entry — green unit tests, 60s stall on every child.
  const deduped = (statuses: Array<string | undefined>): string[] =>
    statuses.filter((status, index) => index === 0 || status !== statuses[index - 1]);
  const stableIdle = ["unknown", "idle", "idle", "idle", "idle"];
  assert.equal(stableIdleRun(stableIdle), true);
  assert.equal(
    stableIdleRun(deduped(stableIdle) as unknown as Array<string | undefined>),
    false,
    "dedup must never feed the stability rule (it destroys the run length)",
  );
});
