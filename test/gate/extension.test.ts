import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerPackage from "../../index.ts";
import registerFixer from "../../runtime/child/fixer-exec.ts";
import registerRuntime from "../../runtime/main.ts";
import { test } from "../temp-dir.ts";

function preserveRole(t: TestContext): void {
  for (const key of ["PI_SIGMA_CHILD", "PI_SIGMA_ROLE"]) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

// Capture registrations only. No sessions, real tools or command strings are executed.
function load(entry: (pi: ExtensionAPI) => void, withUsage = false) {
  const handlers: Function[] = [], commands: Function[] = [], tools: string[] = [];
  entry({
    events: { on() {} }, registerMessageRenderer() {},
    ...(withUsage ? { appendUsage() { assert.fail("no reviewer was dispatched"); } } : {}),
    on(name: string, handler: Function) {
      assert.notEqual(name, "user_bash");
      if (name === "tool_call") handlers.push(handler);
    },
    registerTool(tool: { name: string }) { tools.push(tool.name); },
    registerCommand(name: string, command: { handler: Function }) {
      if (name === "pi-gate") commands.push(command.handler);
    },
  } as unknown as ExtensionAPI);
  return {
    tools, commands, handlers,
    async blocks(toolName: string, input: Record<string, unknown>) {
      const results = await Promise.all(handlers.map(check => check({ toolName, input }, { hasUI: false })));
      return results.filter(result => result?.block).map(result => result.reason);
    },
    async status() {
      assert.equal(commands.length, 1);
      let message = "";
      await commands[0]("", { ui: { notify(text: string) { message = text; } } });
      return message;
    },
  };
}

test("both Sigma parent entries guard model commands once, even before a UI session starts", async (t) => {
  preserveRole(t);
  for (const entry of [registerPackage, registerRuntime]) {
    const parent = load(entry);
    assert.match(await parent.status(), /built into Pi Sigma.*model bash.*sigma_build start.*sigma_job start/);
    const blocked = await parent.blocks("bash", { command: "systemctl --user stop niri.service" });
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /^pi-gate blocked non-query systemctl/);
    assert.deepEqual(await parent.blocks("bash", { command: "systemctl --user status niri.service" }), []);
    for (const name of ["sigma_build", "sigma_job"]) {
      assert.equal((await parent.blocks(name, { action: "start", argv: ["kill", "0"] })).length, 1);
      assert.deepEqual(await parent.blocks(name, { action: "status", id: "fixture" }), []);
    }
    assert.deepEqual(await parent.blocks("run", { command: ["kill", "0"] }), []);
    assert.deepEqual(await parent.blocks("subagent", { role: "explorer" }), []);
    const reasons = await parent.blocks("subagent", { role: "reviewer" });
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], process.platform === "linux" ? /requires Pi 1\.11\.0/ : /requires Linux.*\/proc/);
  }
});

test("having a usage hook cannot override the Reviewer SDK version or the dispatch ticket", async (t) => {
  preserveRole(t);
  const parent = load(registerPackage, true);
  for (const role of ["explorer", "fixer", "librarian"]) {
    assert.deepEqual(await parent.blocks("subagent", { role }), []);
  }
  const reasons = await parent.blocks("subagent", { role: "reviewer" });
  assert.equal(reasons.length, 1);
  if (process.platform !== "linux") assert.match(reasons[0], /requires Linux.*\/proc/);
  else if (VERSION === "1.11.0") assert.match(reasons[0], /Missing bound reviewer dispatch/);
  else assert.equal(reasons[0], `Reviewer requires Pi 1.11.0 with usage accounting (found ${VERSION})`);
});

test("the parent stays inactive in children; only the Fixer entry pairs the guard with run", async (t) => {
  preserveRole(t);
  process.env.PI_SIGMA_CHILD = "1";
  for (const role of ["explorer", "librarian", "reviewer", "fixer"]) {
    process.env.PI_SIGMA_ROLE = role;
    const parent = load(registerPackage);
    assert.equal(parent.handlers.length, 0);
    assert.equal(parent.commands.length, 0);
    const child = load(registerFixer);
    if (role !== "fixer") {
      assert.deepEqual(child.tools, []);
      assert.equal(child.handlers.length, 0);
      assert.equal(child.commands.length, 0);
      continue;
    }
    assert.deepEqual(child.tools, ["run"]);
    assert.match(await child.status(), process.platform === "win32" ? /Fixer run.*npm requires Linux/ : /Fixer run.*npm script checks required/);
    assert.deepEqual(await child.blocks("run", { command: ["npm", "test"] }), []);
    const blocked = await child.blocks("run", { command: ["kill", "0"] });
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /^pi-gate blocked process signaling/);
  }
});
