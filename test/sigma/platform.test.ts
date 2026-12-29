import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { executableOnPath, isStringArgv } from "../../runtime/sigma/command.ts";
import { detectContext, Herdr, herdrAvailability, waitForShellReady } from "../../runtime/sigma/herdr.ts";
import { linuxProcessRequirement } from "../../runtime/sigma/process-identity.ts";
import { assertWriteAllowed } from "../../runtime/sigma/path-policy.ts";
import { isRowVisibleInCurrentScope } from "../../runtime/modules/subagent/live-policy.ts";
import { isPlainObject, isRecord } from "../../runtime/sigma/values.ts";
import { blockedArgv } from "../../runtime/modules/gate/policy.ts";
import { registerBuildTasks } from "../../runtime/modules/job/extension.ts";
import { managedPi } from "../../scripts/managed-pi.ts";
import { test, tempDir } from "../temp-dir.ts";

test("a missing workspace or CLI gives a reason without using a real server", async (t) => {
  const before = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = join(tempDir("sigma-no-herdr-"), "absent");
  t.after(() => {
    if (before === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = before;
  });
  assert.match((await herdrAvailability(detectContext({}))).reason!, /HERDR_ENV/);
  assert.match((await herdrAvailability({ available: true })).reason!, /WORKSPACE_ID/);
  assert.match(detectContext({ HERDR_ENV: "1", HERDR_SOCKET_PATH: " " }).reason!, /SOCKET_PATH/);
  assert.match((await herdrAvailability({ available: true, workspaceId: " " })).reason!, /WORKSPACE_ID/);
  const context = { available: true, workspaceId: "fixture" };
  const verdict = await herdrAvailability(context);
  assert.equal(verdict.available, false);
  assert.match(verdict.reason!, /CLI unavailable.*PATH/);
  await assert.rejects(herdrAvailability(context, AbortSignal.abort()), /abort/i);
});

test("only a harmless shell probe is retried and its echo never matches the output marker", async () => {
  const client = new Herdr({ available: true });
  const commands: string[] = [];
  client.runInPaneAsync = async (id, command) => {
    assert.equal(id, "child");
    commands.push(command);
  };
  client.waitPaneOutputAsync = async (id, match, timeout) => {
    assert.equal(id, "child");
    assert.equal(timeout, 75);
    assert.equal(commands.at(-1)!.includes(match), false);
    return commands.length === 2;
  };
  assert.equal(await waitForShellReady(client, "child", { timeoutMs: 75, attempts: 3 }), true);
  assert.equal(commands.length, 2);
  for (const command of commands) {
    assert.match(command, process.platform === "win32" ? /^\$null = 0; Write-Output / : /^true; echo /);
  }
  await assert.rejects(waitForShellReady(client, "child", { timeoutMs: 1, attempts: 1, signal: AbortSignal.abort() }), /abort/i);
  assert.equal(commands.length, 2);
});

test("a missing Linux process interface disables only the real tmux runner", async () => {
  if (process.platform === "linux") {
    assert.equal(linuxProcessRequirement(), undefined);
    return;
  }
  for (const kind of ["job", "build"] as const) {
    let tool: any;
    const source = registerBuildTasks({
      registerTool(value: unknown) { tool = value; }, on() {},
    } as never, undefined, kind);
    assert.equal(tool.name, `sigma_${kind}`);
    assert.deepEqual(source.list({} as never), []);
    const result = await tool.execute("test", { action: "start" }, undefined, undefined, {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Linux.*nothing was started/);
  }
});

test("argv, executable lookup and gate checks include native Windows spellings", () => {
  const dir = tempDir("sigma-executable-");
  const path = join(dir, process.platform === "win32" ? "fixture.exe" : "fixture");
  writeFileSync(path, "", { mode: 0o700 });
  assert.equal(executableOnPath("fixture", ["", ".", dir].join(delimiter)), path);
  assert.equal(executableOnPath("../fixture", dir), undefined);
  assert.equal(executableOnPath("fixture", "."), undefined);
  if (process.platform === "win32") assert.equal(executableOnPath("fixture", `"${dir}"`), path);
  assert.equal(isStringArgv(Array(1)), false);
  assert.equal(isStringArgv(["cmd", 42]), false);
  assert.equal(isStringArgv(["cmd", ""]), true);
  assert.match(blockedArgv(["C:\\Windows\\System32\\TaSkKiLl.EXE", "/PID", "123"])!, /signaling/);
  assert.match(blockedArgv(["shutdown.exe", "/s"])!, /power/);
});

test("case variations respect the native filesystem's workspace and Git boundaries", () => {
  const root = tempDir("sigma-path-case-");
  const cwd = join(root, "Repo");
  const sameScope = isRowVisibleInCurrentScope({ cwd }, join(root, "repo"));
  assert.equal(sameScope, process.platform === "win32");
  assert.throws(() => assertWriteAllowed(join(root, ".git", "index"), [root]), /\.git/);
  if (process.platform === "win32") {
    for (const alias of [".GiT", ".git.", ".GIT "]) {
      assert.throws(() => assertWriteAllowed(join(root, alias, "index"), [root]), /\.git/i);
    }
  }
});

test("a managed release is located read-only and never follows a path in current-version", () => {
  const install = tempDir("sigma-install-");
  const pointer = join(install, "current-version");
  writeFileSync(pointer, "../outside");
  assert.throws(() => managedPi(install), /Invalid Pi release/);
  writeFileSync(pointer, "1.2.3\r\n");
  assert.throws(() => managedPi(install), /Missing managed Pi SDK/);
  const packages = join(install, "releases", "1.2.3", "node_modules", "@earendil-works");
  const agent = join(packages, "pi-coding-agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "package.json"), "{}");
  assert.equal(managedPi(install).packages, packages);
  assert.equal(managedPi(install).view, undefined);
});

test("SDK records and plain configuration objects retain different validation rules", () => {
  assert.equal(isRecord(new Date()), true);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject(Object.create(null)), true);
  for (const value of [null, [], 42]) assert.equal(isRecord(value), false);
});
