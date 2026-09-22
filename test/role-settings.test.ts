import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { saveRoleConfig } from "../runtime/role-config.ts";
import {
  applyModelOverride,
  applyThinkingOverride,
  registerRoleSettingsCommand,
} from "../runtime/role-settings.ts";
import { tempDir, test } from "./temp-dir.ts";

interface SettingsComponent extends Component {
  handleInput(data: string): void;
}

interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
}

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;

function useAgentDir(context: TestContext): string {
  const dir = tempDir("sigma-role-settings-agent-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  return dir;
}

function registered(): { name: string; command: RegisteredCommand } {
  let name = "";
  let command: RegisteredCommand | undefined;
  const pi = {
    registerCommand: (value: string, options: RegisteredCommand) => {
      name = value;
      command = options;
    },
  } as unknown as ExtensionAPI;
  registerRoleSettingsCommand(pi);
  assert.ok(command);
  return { name, command };
}

function baseContext(overrides: Record<string, unknown> = {}) {
  const notifications: Array<{ message: string; level: string }> = [];
  let customCalls = 0;
  const ctx = {
    hasUI: true,
    mode: "tui",
    scopedModels: [
      { model: { provider: "zeta", id: "model-b" }, thinkingLevel: "high" },
      { model: { provider: "alpha", id: "model-a" } },
      { model: { provider: "alpha", id: "model-a" } },
    ],
    modelRegistry: {
      getAvailable: () => [{ provider: "fallback", id: "registry-model" }],
    },
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      custom: () => {
        customCalls += 1;
        return Promise.resolve(undefined);
      },
    },
    ...overrides,
  } as unknown as ExtensionContext;
  return { ctx, notifications, customCalls: () => customCalls };
}

async function openInteractive(): Promise<{
  component: SettingsComponent;
  closePromise: Promise<void>;
  isClosed: () => boolean;
  notifications: Array<{ message: string; level: string }>;
}> {
  const { command } = registered();
  let component: SettingsComponent | undefined;
  let closed = false;
  let resolveCustom: (() => void) | undefined;
  const notifications: Array<{ message: string; level: string }> = [];
  const tui = { requestRender() {} } as TUI;
  const ctx = {
    hasUI: true,
    mode: "tui",
    scopedModels: [
      { model: { provider: "zeta", id: "model-b" }, thinkingLevel: "high" },
      { model: { provider: "alpha", id: "model-a" } },
      { model: { provider: "alpha", id: "model-a" } },
    ],
    modelRegistry: {
      getAvailable: () => [{ provider: "fallback", id: "registry-model" }],
    },
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      custom: (
        factory: (
          tui: TUI,
          theme: Theme,
          keybindings: KeybindingsManager,
          done: (value: void) => void,
        ) => Component,
        options: unknown,
      ) => {
        // /pi-sigma renders as a full-width inline panel (like /board), so the
        // custom() call must not pass overlay options at all.
        assert.equal(options, undefined);
        return new Promise<void>((resolve) => {
          resolveCustom = resolve;
          component = factory(tui, theme, {} as KeybindingsManager, () => {
            closed = true;
            resolve();
          }) as SettingsComponent;
        });
      },
    },
  } as unknown as ExtensionContext;

  const closePromise = Promise.resolve(command.handler("", ctx));
  assert.ok(component);
  return {
    component,
    closePromise,
    isClosed: () => closed,
    notifications,
  };
}

test("registers /pi-sigma with a description", (context) => {
  useAgentDir(context);
  const { name, command } = registered();
  assert.equal(name, "pi-sigma");
  assert.match(command.description ?? "", /role models and thinking effort/i);
});

test("non-UI command reports a summary and never opens custom UI", async (context) => {
  useAgentDir(context);
  const { command } = registered();
  const state = baseContext({ hasUI: false });
  await command.handler("", state.ctx);
  assert.equal(state.customCalls(), 0);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, "info");
  // The default panel language is Chinese, and the summary follows it.
  assert.match(state.notifications[0].message, /explorer · 模型:/);
  assert.match(state.notifications[0].message, /配置: .*pi-sigma\.json/);
});

test("RPC mode reports a summary and never opens custom UI", async (context) => {
  useAgentDir(context);
  const { command } = registered();
  const state = baseContext({ mode: "rpc" });
  await command.handler("", state.ctx);
  assert.equal(state.customCalls(), 0);
  assert.equal(state.notifications.length, 1);
  assert.match(state.notifications[0].message, /librarian · 模型:/);
});

test("left/right switches tabs and Enter edits the selected setting", async (context) => {
  const dir = useAgentDir(context);
  const settings = await openInteractive();
  // The no-overlay panel must frame itself like /board: full-width borders
  // top and bottom, so it reads as an inline page rather than a floating box.
  const framed = settings.component.render(80);
  const border = "─".repeat(80);
  assert.equal(framed[framed.length - 1], border);
  assert.match(framed.join("\n"), /Pi Sigma 设置/);
  // The tab strip is open-tui shaped: the active tab is bracketed.
  assert.match(framed.join("\n"), /\[角色\]/);

  // Starts on Roles; left wraps to the last tab (Language), right comes back.
  settings.component.handleInput("\x1b[D");
  assert.match(settings.component.render(120).join("\n"), /\[语言\]/);
  settings.component.handleInput("\x1b[C");
  assert.match(settings.component.render(120).join("\n"), /\[角色\]/);

  // The first row is `explorer · model`; Enter opens the filterable picker.
  settings.component.handleInput("\r");
  assert.match(settings.component.render(80).join("\n"), /筛选:/);
  for (const key of "alpha") settings.component.handleInput(key);
  assert.match(settings.component.render(80).join("\n"), /alpha\/model-a/);
  assert.doesNotMatch(settings.component.render(80).join("\n"), /zeta\/model-b/);
  settings.component.handleInput("\x1b[B");
  settings.component.handleInput("\r");
  assert.match(settings.component.render(240).join("\n"), /生效: alpha\/model-a/);
  // Down to `explorer · thinking`, then space cycles off.
  settings.component.handleInput("\x1b[B");
  settings.component.handleInput(" ");
  assert.match(settings.component.render(240).join("\n"), /explorer · 思考档位/);

  // The document is the expanded settings file, so only the role slice is pinned here.
  const written = JSON.parse(readFileSync(join(dir, "pi-sigma.json"), "utf8"));
  assert.deepEqual(written.roles, { explorer: { model: "alpha/model-a", thinking: "off" } });
  assert.equal(written.version, 1);
  // Esc closes from the field level, exactly like open-tui.
  settings.component.handleInput("\x1b");
  assert.equal(settings.isClosed(), true);
  await settings.closePromise;
  assert.deepEqual(settings.notifications, []);
});

test("choosing inherit for both fields removes the role override", async (context) => {
  const dir = useAgentDir(context);
  saveRoleConfig({
    version: 1,
    roles: { explorer: { model: "alpha/model-a", thinking: "max" } },
  });
  const settings = await openInteractive();

  // explorer · model: the picker opens on the current override, so Up reaches (inherit).
  settings.component.handleInput("\r");
  settings.component.handleInput("\x1b[A");
  settings.component.handleInput("\r");
  // Down to thinking, then cycle `max` past the end of the list back to (inherit).
  settings.component.handleInput("\x1b[B");
  settings.component.handleInput(" ");

  const written = JSON.parse(readFileSync(join(dir, "pi-sigma.json"), "utf8"));
  // Both axes were cleared, so the role carries no override any more.
  assert.deepEqual(written.roles, {});
  settings.component.handleInput("q");
  assert.equal(settings.isClosed(), true);
  await settings.closePromise;
});

test("Esc in the model picker returns without changing, then Esc closes", async (context) => {
  const dir = useAgentDir(context);
  const settings = await openInteractive();
  settings.component.handleInput(" ");
  settings.component.handleInput("\x1b[B");
  settings.component.handleInput("\x1b");
  assert.equal(settings.isClosed(), false);
  assert.equal(readFileIfPresent(join(dir, "pi-sigma.json")), undefined);
  settings.component.handleInput("\x1b");
  assert.equal(settings.isClosed(), true);
  await settings.closePromise;
});

test("q filters inside the model picker instead of quitting, then quits from the list", async (context) => {
  useAgentDir(context);
  const settings = await openInteractive();
  settings.component.handleInput("\r");
  settings.component.handleInput("q");
  assert.equal(settings.isClosed(), false);
  assert.match(settings.component.render(80).join("\n"), /q/);
  settings.component.handleInput("\x1b");
  assert.equal(settings.isClosed(), false);
  settings.component.handleInput("q");
  assert.equal(settings.isClosed(), true);
  await settings.closePromise;
});

test("the Language tab switches the whole panel between Chinese and English", async (context) => {
  useAgentDir(context);
  const settings = await openInteractive();
  // Default: Chinese chrome, and the Language tab is last.
  assert.match(settings.component.render(120).join("\n"), /Pi Sigma 设置/);
  settings.component.handleInput("\x1b[D");
  const chinese = settings.component.render(120).join("\n");
  assert.match(chinese, /\[语言\]/);
  assert.match(chinese, /面板语言/);
  assert.match(chinese, /←\/→ 切换标签/);

  // Enter cycles the enum; English is the next value after 中文.
  settings.component.handleInput("\r");
  const english = settings.component.render(120).join("\n");
  assert.match(english, /\[Language\]/);
  assert.match(english, /Panel language/);
  assert.match(english, /←\/→ tab/);
  assert.match(english, /English/);

  // The choice is persisted, so it survives reopening the panel.
  const written = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "pi-sigma.json"), "utf8"));
  assert.equal(written.language, "en");
  settings.component.handleInput("q");
  assert.equal(settings.isClosed(), true);
  await settings.closePromise;
});

test("pure transitions are immutable and inherit clears empty role objects", (context) => {
  useAgentDir(context);
  const original = { version: 1 as const, roles: { fixer: { model: "a/b", thinking: "high" as const } } };
  const noThinking = applyThinkingOverride(original, "fixer", "(inherit)");
  const empty = applyModelOverride(noThinking, "fixer", "(inherit)");
  assert.deepEqual(original.roles.fixer, { model: "a/b", thinking: "high" });
  assert.deepEqual(noThinking.roles.fixer, { model: "a/b" });
  assert.deepEqual(empty, { version: 1, roles: {} });
  assert.notEqual(noThinking, original);
  assert.notEqual(noThinking.roles, original.roles);
});

function readFileIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}
