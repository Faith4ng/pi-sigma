import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PI_GATE_NPM_SHELL_ENV, prepareGuardedNpm } from "../../runtime/modules/subagent/child-pi-gate.ts";
import { buildPaneChildArgs, childEnv } from "../../runtime/modules/subagent/pane-runner.ts";
import { ROLE_TOOLS, type ChildRunOptions } from "../../runtime/modules/subagent/types.ts";
import { tempDir, test } from "../temp-dir.ts";

function options(role: ChildRunOptions["role"], root: string): ChildRunOptions {
  return {
    role, cwd: root, prompt: "fixture", name: `${role}: fixture`,
    parentSessionPath: join(root, "parent.jsonl"), sessionDir: root,
    sessionId: "fixture-session", taskId: "fixture-task",
    timeoutSeconds: 60, signal: new AbortController().signal,
  };
}

test("only Fixer explicitly loads the operator's pi-gate without widening the existing tool list", () => {
  const agentDir = tempDir("sigma-pi-gate-agent-");
  const repoRuntime = join(import.meta.dirname, "../..", "runtime");
  const gateDir = join(agentDir, "extensions", "pi-gate");
  const entry = join(gateDir, "index.ts");
  const unrelated = join(agentDir, "extensions", "unrelated.ts");
  mkdirSync(gateDir, { recursive: true });

  const fixer = options("fixer", agentDir);
  assert.equal(childEnv(fixer, agentDir)[PI_GATE_NPM_SHELL_ENV], "");
  const before = buildPaneChildArgs(fixer, agentDir, repoRuntime);
  writeFileSync(entry, "// gate path fixture, not loaded\n");
  writeFileSync(unrelated, "// not allowlisted\n");
  assert.deepEqual(buildPaneChildArgs(fixer, agentDir, repoRuntime), [...before, "-e", entry]);
  assert.equal(childEnv(fixer, agentDir)[PI_GATE_NPM_SHELL_ENV], join(gateDir, "npm-script-shell.sh"));

  for (const role of ["explorer", "librarian", "fixer"] as const) {
    const child = options(role, agentDir);
    const args = buildPaneChildArgs(child, agentDir, repoRuntime);
    assert.equal(args[0], "--no-extensions");
    assert.equal(args.includes(entry), role === "fixer");
    assert.equal(args.includes(unrelated), false);
    assert.equal(args[args.indexOf("--tools") + 1], ROLE_TOOLS[role].join(","));
    if (role !== "fixer") assert.equal(childEnv(child, agentDir)[PI_GATE_NPM_SHELL_ENV], "");
  }
});

test("guarded npm uses the configured shell with a fixed wrapper, without running either in the fixture", async () => {
  const root = tempDir("sigma-pi-gate-exec-");
  const wrapper = join(root, "npm-script-shell.sh");
  const shell = join(root, "bash");
  for (const file of [wrapper, shell]) writeFileSync(file, "# fixture, not executed\n", { mode: 0o700 });
  const env = { PATH: root };
  const { signal } = new AbortController();
  const launch = await prepareGuardedNpm(wrapper, root, env, signal, async (cwd, received, querySignal) => {
    assert.equal(cwd, root);
    assert.equal(received, env);
    assert.equal(querySignal, signal);
    return "bash\n";
  });
  assert.equal(launch.option, `--script-shell=${wrapper}`);
  assert.deepEqual(launch.env, { PATH: root, PI_GATE_NPM_NODE: process.execPath, PI_GATE_NPM_REAL_SHELL: shell });
  assert.deepEqual(env, { PATH: root });
});

test("unavailable npm wrapper or uninspectable shell never falls back to an unguarded launch", async () => {
  const root = tempDir("sigma-pi-gate-fail-");
  const wrapper = join(root, "npm-script-shell.sh");
  await assert.rejects(prepareGuardedNpm(wrapper, root, {}, undefined, async () => {
    assert.fail("must reject before reading any npm config if the wrapper is missing");
  }), /missing or not executable/);
  writeFileSync(wrapper, "# fixture, not executed\n", { mode: 0o700 });
  await assert.rejects(prepareGuardedNpm(wrapper, root, {}, undefined, async () => "fish\n"), /only with sh, bash, or dash/);
  await assert.rejects(prepareGuardedNpm(wrapper, root, {}, undefined, async () => {
    throw new Error("mock npm config failure");
  }), /verification was not started/);
});
