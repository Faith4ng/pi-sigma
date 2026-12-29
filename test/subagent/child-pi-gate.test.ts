import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GATE_NPM_SHELL, prepareGuardedNpm } from "../../runtime/modules/subagent/child-pi-gate.ts";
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

test("Fixer loads its built-in guard with run and ignores a retained standalone pi-gate", () => {
  const agentDir = tempDir("sigma-pi-gate-agent-");
  const repoRuntime = join(import.meta.dirname, "../..", "runtime");
  const gateDir = join(agentDir, "extensions", "pi-gate");
  const entry = join(gateDir, "index.ts");
  const unrelated = join(agentDir, "extensions", "unrelated.ts");
  mkdirSync(gateDir, { recursive: true });

  const fixer = options("fixer", agentDir);
  const before = buildPaneChildArgs(fixer, agentDir, repoRuntime);
  writeFileSync(entry, "// standalone extension kept for rollback\n");
  writeFileSync(unrelated, "// not allowlisted\n");
  assert.deepEqual(buildPaneChildArgs(fixer, agentDir, repoRuntime), before);

  for (const role of ["explorer", "librarian", "fixer"] as const) {
    const child = options(role, agentDir);
    const args = buildPaneChildArgs(child, agentDir, repoRuntime);
    assert.equal(args[0], "--no-extensions");
    assert.equal(args.includes(entry), false);
    assert.equal(args.includes(join(repoRuntime, "child", "fixer-exec.ts")), role === "fixer");
    assert.equal(args.includes(unrelated), false);
    assert.equal(args[args.indexOf("--tools") + 1], ROLE_TOOLS[role].join(","));
    assert.equal(Object.hasOwn(childEnv(child), "PI_SIGMA_PI_GATE_NPM_SHELL"), false);
  }

  fixer.profile = { tools: ["read"], instructions: "Read only", source: "builtin" };
  fixer.resumeSessionPath = join(agentDir, "resume.jsonl");
  const resumed = buildPaneChildArgs(fixer, agentDir, repoRuntime);
  assert.equal(resumed.includes(entry), false);
  assert.equal(resumed[resumed.indexOf("--tools") + 1], "read");
  assert.deepEqual(JSON.parse(childEnv(fixer).PI_SIGMA_ALLOWED_TOOLS), ["read"]);
});

test("guarded npm uses the configured shell with a fixed wrapper, without running either in the fixture", async () => {
  const root = tempDir("sigma-pi-gate-exec-");
  const wrapper = join(import.meta.dirname, "../../runtime/modules/gate/npm-script-shell.sh");
  assert.equal(GATE_NPM_SHELL, wrapper);
  const shell = join(root, "bash");
  writeFileSync(shell, "# fixture, not executed\n", { mode: 0o700 });
  const env = { PATH: root };
  const { signal } = new AbortController();
  if (process.platform === "win32") {
    await assert.rejects(prepareGuardedNpm(wrapper, root, env, signal, async () => {
      assert.fail("a native Windows host must never start a POSIX npm wrapper");
    }), /POSIX.*Linux/);
    return;
  }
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
  const inert = join(root, "not-executable.sh");
  writeFileSync(inert, "# fixture\n", { mode: 0o600 });
  if (process.platform === "win32") {
    await assert.rejects(prepareGuardedNpm(inert, root, {}), /Guarded npm requires a POSIX script-shell/);
    return;
  }
  for (const path of [wrapper, inert]) {
    await assert.rejects(prepareGuardedNpm(path, root, {}, undefined, async () => {
      assert.fail("must reject before reading any npm config if the wrapper is unavailable");
    }), /missing or not executable/);
  }
  writeFileSync(wrapper, "# fixture, not executed\n", { mode: 0o700 });
  await assert.rejects(prepareGuardedNpm(wrapper, root, {}, undefined, async () => "fish\n"), /only with sh, bash, or dash/);
  await assert.rejects(prepareGuardedNpm(wrapper, root, {}, undefined, async () => {
    throw new Error("mock npm config failure");
  }), /verification was not started/);
});
