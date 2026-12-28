import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { SESSION_ROLE_CUSTOM_TYPE, SESSION_ROLE_VERSION } from "../../runtime/sigma/session-role-settings.ts";
import type { AppendEntryTarget } from "../../runtime/sigma/session-role-settings.ts";
import {
  buildRoleSettingsCallbacks,
  commitSessionRoles,
  registerRoleSettingsCommand,
  sessionCommitFailureMessage,
  sessionPendingPersistenceMessage,
  sessionRoleSummaryLine,
} from "../../runtime/sigma/role-settings.ts";
import { loadSettings, saveSettings } from "../../runtime/sigma/settings.ts";
import { tempDir, test } from "../temp-dir.ts";

type RegisteredCommand = Parameters<ExtensionAPI["registerCommand"]>[1];
type CustomFactory = Parameters<ExtensionCommandContext["ui"]["custom"]>[0];
type SessionEntry = ReturnType<ExtensionCommandContext["sessionManager"]["getEntries"]>[number];
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;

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

/** A real-shaped `pi` stub: only `appendEntry` is used by this module. */
function piStub(): { pi: AppendEntryTarget; appended: Array<{ customType: string; data: unknown }> } {
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => { appended.push({ customType, data }); },
  };
  return { pi, appended };
}

function entry(ownerSessionId: string, roles: unknown, id = "e1"): CustomEntry {
  return {
    type: "custom",
    customType: SESSION_ROLE_CUSTOM_TYPE,
    data: { version: SESSION_ROLE_VERSION, ownerSessionId, roles },
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
  };
}

/** A minimal but real-shaped command context; `entries` is the session-wide list. */
function context(options: {
  entries?: CustomEntry[];
  sessionId?: string | (() => string);
  sessionFile?: string | null;
  hasUI?: boolean;
  mode?: ExtensionCommandContext["mode"];
  notifications?: Array<{ message: string; level: string }>;
} = {}): {
  ctx: ExtensionCommandContext;
  notifications: Array<{ message: string; level: string }>;
  entries: CustomEntry[];
  customCalls: () => number;
} {
  const notifications = options.notifications ?? [];
  const entries = options.entries ?? [];
  let customCalls = 0;
  const sessionId = options.sessionId ?? "s1";
  const ctx = {
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    cwd: "/workspace",
    model: {
      provider: "parent", id: "model", name: "Fixture model", api: "openai-responses",
      baseUrl: "https://fixture.invalid", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
    },
    modelRegistry: { getAvailable: () => [] },
    sessionManager: {
      getSessionId: () => (typeof sessionId === "function" ? sessionId() : sessionId),
      getEntries: () => entries.slice(),
      getSessionFile: () => options.sessionFile === undefined ? "/fixture/parent.jsonl" : options.sessionFile ?? undefined,
    },
    ui: {
      notify: (message, level = "info") => { notifications.push({ message, level }); },
      custom: (factory) => new Promise((resolve, reject) => {
        customCalls += 1;
        const component = factory(
          { requestRender() {} } as Parameters<CustomFactory>[0],
          theme,
          {} as Parameters<CustomFactory>[2],
          resolve,
        );
        // A fixture closes immediately; the real API returns the done() value,
        // not the Component returned by the factory.
        Promise.resolve(component).then(() => resolve(undefined as never), reject);
      }),
    },
  } satisfies Pick<ExtensionCommandContext, "hasUI" | "mode" | "cwd" | "model"> & {
    modelRegistry: Pick<ExtensionCommandContext["modelRegistry"], "getAvailable">;
    sessionManager: Pick<ExtensionCommandContext["sessionManager"], "getSessionId" | "getEntries" | "getSessionFile">;
    ui: Pick<ExtensionCommandContext["ui"], "notify" | "custom">;
  };
  // Only unused SDK members are omitted. All exercised nested methods above
  // are checked against their real SDK signatures, including generic custom().
  return { ctx: ctx as ExtensionCommandContext, notifications, entries, customCalls: () => customCalls };
}

function registered(): { name: string; command: RegisteredCommand; pi: AppendEntryTarget } {
  let name = "";
  let command: RegisteredCommand | undefined;
  const { pi } = piStub();
  const api: Pick<ExtensionAPI, "registerCommand" | "appendEntry"> = {
    registerCommand: (value: string, options: RegisteredCommand) => {
      name = value;
      command = options;
    },
    appendEntry: pi.appendEntry,
  };
  registerRoleSettingsCommand(api);
  assert.ok(command);
  return { name, command, pi };
}

test("registers /pi-sigma with a description", (t) => {
  useAgentDir(t);
  const { name, command } = registered();
  assert.equal(name, "pi-sigma");
  assert.match(command.description ?? "", /role models and thinking effort/i);
});

test("non-UI summary states default, session, effective and each source", async (t) => {
  useAgentDir(t);
  const seeded = loadSettings().settings;
  seeded.roles.explorer = { model: "defaults/one", thinking: "low" };
  seeded.roles.fixer = { model: "defaults/fixer" };
  saveSettings(seeded);

  const state = context({
    hasUI: false,
    entries: [entry("s1", { explorer: { model: "session/two" } })],
  });
  const { command } = registered();
  await command.handler("", state.ctx);
  assert.equal(state.customCalls(), 0);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0]!.level, "info");
  const message = state.notifications[0]!.message;
  // Default and session values are both shown, plus the effective model and
  // the tier that produced it. No role-profile pin appears any more.
  assert.match(message, /explorer · 默认: defaults\/one/);
  assert.match(message, /explorer · .*会话: session\/two/);
  assert.match(message, /explorer · .*生效: session\/two \(session\)/);
  assert.match(message, /explorer · .*思考: low \(default\)/);
  assert.match(message, /fixer · .*生效: defaults\/fixer \(default\)/);
  assert.match(message, /配置: .*pi-sigma\.json/);
  assert.doesNotMatch(message, /档案|profile/);
});

test("the effective model is independent of the thinking axis", (t) => {
  useAgentDir(t);
  // A session model with no thinking falls back to the default's explicit
  // thinking; the model and thinking tiers are decided separately.
  const line = sessionRoleSummaryLine(
    "explorer",
    { model: "defaults/one", thinking: "high" },
    { model: "session/two" },
    "parent/model",
    "zh",
  );
  assert.match(line, /生效: session\/two \(session\)/);
  assert.match(line, /思考: high \(default\)/);

  // A session thinking override does not change the model tier.
  const thinkingOnlySession = sessionRoleSummaryLine(
    "explorer",
    { model: "defaults/one" },
    { thinking: "max" },
    "parent/model",
    "zh",
  );
  assert.match(thinkingOnlySession, /生效: defaults\/one \(default\)/);
  assert.match(thinkingOnlySession, /思考: max \(session\)/);
});

test("summary shows both thinking tiers and reports a modelless axis as inert", () => {
  const line = sessionRoleSummaryLine("explorer", { thinking: "low" }, { thinking: "high" }, undefined, "en");
  assert.match(line, /default: \(unset\) \[thinking: low\]/);
  assert.match(line, /session: \(unset\) \[thinking: high\]/);
  assert.match(line, /thinking: high — inert \(no model\) \(session\)/);
});

test("parent model is the last tier and named as such", (t) => {
  useAgentDir(t);
  const line = sessionRoleSummaryLine("librarian", undefined, undefined, "parent/model", "en");
  assert.match(line, /effective: parent\/model \(parent\)/);
  assert.match(line, /thinking: model default \(model\)/);
});

test("global commit persists to the settings file; session commit appends a custom entry only", (context_) => {
  const dir = useAgentDir(context_);
  const { pi, appended } = piStub();
  const state = context();
  const callbacks = buildRoleSettingsCallbacks({
    ctx: state.ctx,
    pi,
    language: "zh",
    configPath: join(dir, "pi-sigma.json"),
    theme,
    modelCandidates: () => [],
    requestRender: () => {},
    close: () => {},
  });

  const global = loadSettings().settings;
  global.roles = { explorer: { model: "persisted/one" } };
  assert.equal(callbacks.commit(global), true);
  assert.match(readFileSync(join(dir, "pi-sigma.json"), "utf8"), /persisted\/one/);

  assert.deepEqual(callbacks.getSessionRoles(), {});
  assert.equal(callbacks.commitSessionRoles({ explorer: { model: "session/two" } }), true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.customType, SESSION_ROLE_CUSTOM_TYPE);
  assert.deepEqual(appended[0]!.data, {
    version: SESSION_ROLE_VERSION,
    ownerSessionId: "s1",
    roles: { explorer: { model: "session/two" } },
  });
  // The temporary value lives in the session entry, not the global document.
  const written = JSON.parse(readFileSync(join(dir, "pi-sigma.json"), "utf8"));
  assert.deepEqual(written.roles, { explorer: { model: "persisted/one" } });
  assert.doesNotMatch(JSON.stringify(written), /session\/two/);
});

test("session-save notifications follow a language change in the open panel", (t) => {
  const dir = useAgentDir(t);
  const state = context();
  const callbacks = buildRoleSettingsCallbacks({
    ctx: state.ctx, pi: piStub().pi, language: "zh", configPath: join(dir, "pi-sigma.json"), theme,
    modelCandidates: () => [], requestRender: () => {}, close: () => {},
  });
  assert.equal(callbacks.commit({ ...callbacks.getSettings(), language: "en" }), true);
  const before = readFileSync(join(dir, "pi-sigma.json"), "utf8");
  assert.equal(callbacks.commitSessionRoles({ fixer: { thinking: "high" } }), true);
  assert.match(state.notifications.at(-1)?.message ?? "", /first message/);
  assert.equal(readFileSync(join(dir, "pi-sigma.json"), "utf8"), before);
});

test("getSessionRoles reads only the current session's latest snapshot", (context_) => {
  useAgentDir(context_);
  const { pi } = piStub();
  const entries = [
    entry("s1", { explorer: { model: "old/one" } }, "old"),
    entry("s2", { explorer: { model: "fork/other" } }, "fork"),
    entry("s1", { fixer: { thinking: "max" } }, "new"),
  ];
  const state = context({ entries });
  const callbacks = buildRoleSettingsCallbacks({
    ctx: state.ctx,
    pi,
    language: "zh",
    configPath: join(process.env.PI_CODING_AGENT_DIR!, "pi-sigma.json"),
    theme,
    modelCandidates: () => [],
    requestRender: () => {},
    close: () => {},
  });
  assert.deepEqual(callbacks.getSessionRoles(), { fixer: { thinking: "max" } });
  assert.equal(callbacks.parentModel(), "parent/model");
  entries.push(entry("s1", {}, "clear"));
  assert.deepEqual(callbacks.getSessionRoles(), {}, "an open panel must not cache the previous roles");
});

test("a failed session write is reported as unconfirmed and never writes the global file", (context_) => {
  const dir = useAgentDir(context_);
  const failing: AppendEntryTarget = {
    appendEntry: () => { throw new Error("EACCES: permission denied"); },
  };
  const state = context();
  const ok = commitSessionRoles(failing, state.ctx, { explorer: { model: "a/b" } }, "zh");
  assert.equal(ok, false);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0]!.level, "error");
  assert.match(state.notifications[0]!.message, /未能确认落盘/);
  assert.match(state.notifications[0]!.message, /EACCES/);
  assert.match(state.notifications[0]!.message, /全局设置文件未被改动/);
  assert.match(state.notifications[0]!.message, /当前会话的取值可能已经改变/);
  // The failure wording never claims the in-memory value was rolled back.
  assert.doesNotMatch(state.notifications[0]!.message, /保留原有|rolled back/);
  assert.equal(existsSync(join(dir, "pi-sigma.json")), false);

  // The English variant says the same thing.
  assert.match(sessionCommitFailureMessage(undefined, "en"), /could not be confirmed on disk/);
  assert.match(sessionCommitFailureMessage(undefined, "en"), /settings file was NOT touched/);
});

test("a throwing append may still change the snapshot returned to the panel", (context_) => {
  const dir = useAgentDir(context_);
  const state = context();
  const pi: AppendEntryTarget = {
    appendEntry: (customType, data) => {
      state.entries.push({ ...entry("s1", {}), customType, data });
      throw new Error("disk write failed after memory append");
    },
  };
  const callbacks = buildRoleSettingsCallbacks({
    ctx: state.ctx, pi, language: "en", configPath: join(dir, "pi-sigma.json"), theme,
    modelCandidates: () => [], requestRender: () => {}, close: () => {},
  });
  assert.equal(callbacks.commitSessionRoles({ fixer: { thinking: "high" } }), false);
  assert.deepEqual(callbacks.getSessionRoles(), { fixer: { thinking: "high" } });
  assert.match(state.notifications[0]!.message, /may already have changed/);
  assert.equal(existsSync(join(dir, "pi-sigma.json")), false);
});

test("a session with no message yet says the value persists with the first message", (context_) => {
  useAgentDir(context_);
  const { pi } = piStub();
  // pi may already have allocated a file path before the first message.
  const state = context({ sessionFile: "/fixture/not-yet-flushed.jsonl" });
  assert.equal(commitSessionRoles(pi, state.ctx, { explorer: { model: "a/b" } }, "zh"), true);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0]!.level, "info");
  assert.match(state.notifications[0]!.message, /首条消息/);
  assert.match(state.notifications[0]!.message, /无消息就退出将无法恢复/);
  assert.match(sessionPendingPersistenceMessage("en"), /first message/);
});

test("a session-manager read failure degrades to no overrides instead of writing global settings", (context_) => {
  const dir = useAgentDir(context_);
  const state = context({ sessionId: () => { throw new Error("no session"); } });
  const outcome = commitSessionRoles(piStub().pi, state.ctx, { explorer: { model: "a/b" } }, "zh");
  assert.equal(outcome, false);
  assert.match(state.notifications[0]!.message, /未能确认落盘/);
  // No silent fallback write of the global configuration.
  assert.equal(existsSync(join(dir, "pi-sigma.json")), false);
});

test("the command opens the inline panel without enumerating models", async (context_) => {
  useAgentDir(context_);
  const { command } = registered();
  const state = context();
  let registryReads = 0;
  state.ctx.modelRegistry.getAvailable = () => { registryReads += 1; return []; };
  const opened = Promise.resolve(command.handler("", state.ctx));
  assert.equal(state.customCalls(), 1);
  await opened;
  assert.equal(registryReads, 0);
});
