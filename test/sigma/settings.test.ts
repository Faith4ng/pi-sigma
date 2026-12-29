import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import {
  DEFAULT_SETTINGS,
  applyRoleOverride,
  clampSettings,
  defaultSettings,
  invalidateSettingsCache,
  loadSettings,
  saveSettings,
  settingsPath,
  withRoleAxis,
} from "../../runtime/sigma/settings.ts";
import {
  applyEditedValue,
  fieldsForGroup,
  formatFieldValue,
  groupLabel,
  pick,
  readPath,
  saveFailureMessage,
  SIGMA_GROUPS,
  SIGMA_SETTING_FIELDS,
  withPath,
} from "../../runtime/sigma/sigma-ui.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { tempDir, test } from "../temp-dir.ts";
import { SigmaSettingsUi } from "../../runtime/sigma/sigma-ui.ts";

interface SettingsComponent extends Component {
  handleInput(data: string): void;
}

function useAgentDir(context: TestContext): string {
  const dir = tempDir("sigma-settings-agent-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  return dir;
}

test("missing settings file seeds role defaults once and persists the marker", (context) => {
  const dir = useAgentDir(context);
  const loaded = loadSettings();
  assert.deepEqual({ ...loaded.settings, roles: {} }, DEFAULT_SETTINGS);
  assert.ok(Object.keys(loaded.settings.roles).length > 0);
  assert.equal(loaded.settings.roleDefaultsVersion, 1);
  assert.deepEqual(loaded.warnings, []);
  assert.equal(settingsPath(), join(dir, "pi-sigma.json"));
  assert.deepEqual(JSON.parse(readFileSync(settingsPath(), "utf8")), loaded.settings);
  assert.deepEqual(loadSettings().settings, loaded.settings);
});

test("a full document round-trips through save and load", (context) => {
  useAgentDir(context);
  const settings = defaultSettings();
  settings.panes.finishedPaneTtlMs = 60_000;
  settings.notifications.stalledPush = false;
  settings.limits.modelFallbacks = 1;
  settings.librarian.searchBackends = ["exa-rest", { tool: "mcp__docs__search", queryParam: "phrase", limitParam: "top_k" }];
  assert.equal(saveSettings(settings), true);
  const loaded = loadSettings();
  assert.deepEqual(loaded.settings, settings);
  assert.deepEqual(loaded.warnings, []);
});

test("the expanded file stays readable by a reader that only knows version and roles", (context) => {
  const dir = useAgentDir(context);
  const settings = defaultSettings();
  settings.roles.explorer = { model: "alpha/model-a", thinking: "high" };
  saveSettings(settings);
  // Unknown top-level groups must not disturb the older `{ version, roles }` reader.
  const written = JSON.parse(readFileSync(join(dir, "pi-sigma.json"), "utf8"));
  assert.equal(written.version, 1);
  assert.deepEqual(written.roles, { explorer: { model: "alpha/model-a", thinking: "high" } });
});

test("broken fields clamp back to defaults while valid siblings survive", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    roleDefaultsVersion: 1,
    limits: { maxActiveChildren: 999, maxAttempts: "nope", modelFallbacks: 7 },
    panes: { finishedPaneTtlMs: -5 },
    display: { cardLines: 500 },
    librarian: { searchBackends: ["bash"], egressTrust: "proxy" },
  }), "utf8");

  const loaded = loadSettings();
  assert.equal(loaded.settings.limits.maxActiveChildren, 32);
  assert.equal(loaded.settings.limits.maxAttempts, 3);
  assert.equal(loaded.settings.limits.modelFallbacks, 2);
  assert.equal(loaded.settings.panes.finishedPaneTtlMs, 0);
  assert.equal(loaded.settings.display.cardLines, 20);
  assert.deepEqual(loaded.settings.librarian.searchBackends, [], "invalid capability config must not grant default access");
  assert.equal(loaded.settings.librarian.egressTrust, "proxy");
  assert.match(loaded.warnings[0]!.message, /invalid librarian\.searchBackends/);
});

test("legacy search defaults migrate without overriding an existing provider choice or changing the file", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  for (const webProvider of ["exa", "tavily", "duckduckgo"]) {
    const old = JSON.stringify({ version: 1, roleDefaultsVersion: 1, librarian: { webProvider, egressTrust: "proxy" } });
    writeFileSync(path, old);
    const { settings, warnings } = loadSettings();
    assert.equal(readFileSync(path, "utf8"), old);
    assert.equal(settings.librarian.egressTrust, "proxy");
    assert.deepEqual(settings.librarian.searchBackends, webProvider === "exa" ? DEFAULT_SETTINGS.librarian.searchBackends : []);
    assert.equal(warnings.length, webProvider === "exa" ? 0 : 1);
  }
});

test("the search backend editor accepts ordered exact bindings and fails closed on a malformed edit", (context) => {
  useAgentDir(context);
  const base = defaultSettings();
  const field = fieldsForGroup("librarian").find(({ key }) => key === "librarian.searchBackends")!;
  const bindings = '["exa-rest", "mcp__docs__search", {"tool":"mcp__catalog__lookup","queryParam":"phrase"}]';
  assert.deepEqual(applyEditedValue(base, field, bindings)?.librarian.searchBackends, [
    "exa-rest", { tool: "mcp__docs__search" }, { tool: "mcp__catalog__lookup", queryParam: "phrase" },
  ]);
  assert.deepEqual(applyEditedValue(base, field, "[]")?.librarian.searchBackends, []);
  assert.equal(applyEditedValue(base, field, '["exa-rest", "exa-rest"]'), undefined);
  assert.equal(applyEditedValue(base, field, '[{"tool":"exa-rest","url":"https://example.test"}]'), undefined);
  assert.equal(applyEditedValue(base, field, '["mcp__docs__*"]'), undefined);
  assert.equal(applyEditedValue(base, field, "["), undefined);
});

test("an unparseable or wrongly versioned document degrades to defaults with one warning", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "{ not json", "utf8");
  const broken = loadSettings();
  assert.deepEqual(broken.settings, DEFAULT_SETTINGS);
  assert.equal(broken.warnings.length, 1);

  writeFileSync(path, JSON.stringify({ version: 2 }), "utf8");
  const versioned = loadSettings();
  assert.deepEqual(versioned.settings, DEFAULT_SETTINGS);
  assert.equal(versioned.warnings.length, 1);
});

test("clampSettings is idempotent and never invents a value", (context) => {
  useAgentDir(context);
  const once = clampSettings(defaultSettings());
  const twice = clampSettings(once);
  assert.deepEqual(once, twice);
  assert.deepEqual(once, DEFAULT_SETTINGS);
});

test("role axis writers stay immutable and drop an emptied override", (context) => {
  useAgentDir(context);
  const base = defaultSettings();
  const withModel = withRoleAxis(base, "fixer", "model", "a/b");
  assert.deepEqual(base.roles, {});
  assert.deepEqual(withModel.roles.fixer, { model: "a/b" });
  const cleared = withRoleAxis(withModel, "fixer", "model", undefined);
  assert.deepEqual(cleared.roles, {});
  const emptied = applyRoleOverride(withModel, "fixer", {});
  assert.deepEqual(emptied.roles, {});
  assert.notEqual(withModel.roles, base.roles);
});

test("every catalog field declares a distinct key and a known group", (context) => {
  useAgentDir(context);
  const keys = SIGMA_SETTING_FIELDS.map((field) => field.key);
  assert.equal(new Set(keys).size, keys.length, "duplicate setting key");
  assert.equal(SIGMA_SETTING_FIELDS.length, 30);
  for (const field of SIGMA_SETTING_FIELDS) {
    assert.ok((SIGMA_GROUPS as readonly string[]).includes(field.group), `unknown group ${field.group}`);
    // Every string is bilingual: a missing side would render as `undefined`.
    assert.ok(field.label.zh.length > 0 && field.label.en.length > 0, `${field.key} needs a bilingual label`);
    assert.ok(field.description.zh.length > 0 && field.description.en.length > 0, `${field.key} needs a bilingual description`);
    // Every non-role catalog key must address a default, or the panel renders "(default)".
    // Role axes legitimately default to *absent*, which is their "inherit" state.
    if (!field.key.startsWith("roles.")) {
      assert.notEqual(readPath(DEFAULT_SETTINGS, field.key), undefined, `${field.key} is not in the defaults`);
    }
  }
  assert.equal(
    SIGMA_GROUPS.reduce((total, group) => total + fieldsForGroup(group).length, 0),
    SIGMA_SETTING_FIELDS.length,
    "a field is not reachable from its group",
  );
});

test("numeric settings have the same defaults and limits on disk and in the UI", (context) => {
  useAgentDir(context);
  for (const field of SIGMA_SETTING_FIELDS) {
    const { key, control } = field;
    if (control.type !== "number") continue;
    const initial = readPath(DEFAULT_SETTINGS, key);
    const normalize = (value: number) => readPath(clampSettings(withPath(defaultSettings(), key, value)), key);
    assert.equal(normalize(NaN), initial, key);
    for (const [value, expected] of [
      [control.min - 1, control.min], [control.max + 1, control.max], [control.min + 0.75, control.min],
    ]) {
      assert.equal(normalize(value), expected, key);
      assert.equal(readPath(applyEditedValue(defaultSettings(), field, String(value))!, key), expected, key);
    }
  }
});

test("withPath addresses nested leaves and deletes on undefined", (context) => {
  useAgentDir(context);
  const base = defaultSettings();
  const updated = withPath(base, "notifications.stalledPushLimit", 5);
  assert.equal(readPath(updated, "notifications.stalledPushLimit"), 5);
  assert.equal(readPath(base, "notifications.stalledPushLimit"), 2, "withPath must not mutate");
  const deleted = withPath(base, "roles.explorer.model", undefined);
  assert.equal(readPath(deleted, "roles.explorer.model"), undefined);
});

test("edited values are clamped, typed, and rejected when unparseable", (context) => {
  useAgentDir(context);
  const base = defaultSettings();
  const byKey = new Map(SIGMA_SETTING_FIELDS.map((field) => [field.key, field]));

  const ttl = applyEditedValue(base, byKey.get("panes.finishedPaneTtlMs")!, "999999999");
  assert.equal(readPath(ttl, "panes.finishedPaneTtlMs"), 86_400_000);

  const push = applyEditedValue(base, byKey.get("notifications.stalledPush")!, "false");
  assert.equal(readPath(push, "notifications.stalledPush"), false);

  // A numeric enum must survive as a number, not the string its option list carries.
  const fallbacks = applyEditedValue(base, byKey.get("limits.modelFallbacks")!, "1");
  assert.equal(readPath(fallbacks, "limits.modelFallbacks"), 1);

  assert.equal(applyEditedValue(base, byKey.get("limits.maxAttempts")!, "not-a-number"), undefined);

  const inherit = applyEditedValue(base, byKey.get("librarian.egressTrust")!, "");
  // Clamping materializes every field, so "inherit" lands on the declared default.
  assert.equal(readPath(inherit, "librarian.egressTrust"), "");
});

test("formatFieldValue renders units, toggles, and inherit states", (context) => {
  useAgentDir(context);
  const settings = defaultSettings();
  const byKey = new Map(SIGMA_SETTING_FIELDS.map((field) => [field.key, field]));
  assert.equal(formatFieldValue(byKey.get("panes.finishedPaneTtlMs")!, settings), "300000 ms (5m)");
  assert.equal(formatFieldValue(byKey.get("notifications.stalledPush")!, settings), "on");
  assert.equal(formatFieldValue(byKey.get("roles.explorer.model")!, settings), "(继承)");
  assert.equal(formatFieldValue(byKey.get("roles.explorer.thinking")!, settings), "(继承)");
  assert.equal(formatFieldValue(byKey.get("limits.reuseWindowMinutes")!, settings), "120m");
  // The same row follows the panel language.
  assert.equal(formatFieldValue(byKey.get("roles.explorer.model")!, settings, "en"), "(inherit)");
  assert.equal(formatFieldValue(byKey.get("language")!, settings, "en"), "中文");
});

test("the authorization group lives on the Supervision tab with a safe default", (context) => {
  useAgentDir(context);
  const byKey = new Map(SIGMA_SETTING_FIELDS.map((field) => [field.key, field]));
  for (const key of ["authorization.enabled", "authorization.timeoutMs", "authorization.timeoutAction"]) {
    const field = byKey.get(key);
    assert.ok(field, `${key} must be in the settings catalog`);
    assert.equal(field!.group, "supervision", `${key} belongs on the supervision tab, not notifications`);
    assert.notEqual(readPath(DEFAULT_SETTINGS, key), undefined, `${key} must have a default`);
  }
  // Shipped defaults: off, 30s, deny.
  assert.deepEqual(DEFAULT_SETTINGS.authorization, { enabled: false, timeoutMs: 30_000, timeoutAction: "deny" });
  assert.equal(formatFieldValue(byKey.get("authorization.enabled")!, defaultSettings()), "off");
  assert.equal(formatFieldValue(byKey.get("authorization.timeoutMs")!, defaultSettings()), "30000 ms (30s)");
  assert.equal(formatFieldValue(byKey.get("authorization.timeoutAction")!, defaultSettings()), "deny");
});

test("editing the authorization rows through the panel clamps and persists", (context) => {
  useAgentDir(context);
  const byKey = new Map(SIGMA_SETTING_FIELDS.map((field) => [field.key, field]));
  const base = defaultSettings();

  const enabled = applyEditedValue(base, byKey.get("authorization.enabled")!, "true")!;
  assert.equal(enabled.authorization.enabled, true);

  // A timeout below the floor clamps up to 1000ms; 0 is not a disable.
  const tooSmall = applyEditedValue(base, byKey.get("authorization.timeoutMs")!, "0")!;
  assert.equal(tooSmall.authorization.timeoutMs, 1_000);
  const tooBig = applyEditedValue(base, byKey.get("authorization.timeoutMs")!, "999999999")!;
  assert.equal(tooBig.authorization.timeoutMs, 86_400_000);

  const accepted = applyEditedValue(base, byKey.get("authorization.timeoutAction")!, "accept")!;
  assert.equal(accepted.authorization.timeoutAction, "accept");

  const stored = applyEditedValue(base, byKey.get("authorization.timeoutMs")!, "45000")!;
  assert.equal(saveSettings(stored, settingsPath()), true);
  assert.deepEqual(loadSettings().settings.authorization, { enabled: false, timeoutMs: 45_000, timeoutAction: "deny" });
});

test("the panel language defaults to Chinese and is itself a setting", (context) => {
  useAgentDir(context);
  const base = defaultSettings();
  assert.equal(base.language, "zh");

  const byKey = new Map(SIGMA_SETTING_FIELDS.map((field) => [field.key, field]));
  const languageField = byKey.get("language")!;
  assert.equal(languageField.group, "language");
  assert.deepEqual(languageField.control, { type: "enum", options: ["zh", "en"], labels: { zh: "中文", en: "English" } });

  // Switching it to English persists and immediately localizes the panel strings.
  const english = applyEditedValue(base, languageField, "en")!;
  assert.equal(english.language, "en");
  assert.equal(formatFieldValue(byKey.get("notifications.stalledPush")!, english), "on");
  assert.equal(pick({ zh: "角色", en: "Roles" }, english.language), "Roles");
  assert.equal(groupLabel("language", english.language), "Language");
  assert.match(saveFailureMessage("en", "/tmp/x"), /could not be saved/);
  assert.match(saveFailureMessage("zh", "/tmp/x"), /无法保存/);

  // A garbage language falls back to Chinese rather than breaking the load.
  const fallback = clampSettings({ ...base, language: "fr" as never });
  assert.equal(fallback.language, "zh");
});

test("every group renders a localized name in both languages", (context) => {
  useAgentDir(context);
  for (const group of SIGMA_GROUPS) {
    assert.ok(groupLabel(group, "zh").length > 0, `${group} needs a Chinese name`);
    assert.ok(groupLabel(group, "en").length > 0, `${group} needs an English name`);
  }
  assert.equal(SIGMA_GROUPS[SIGMA_GROUPS.length - 1], "language");
});

test("all tabs share the fixed panel height, whatever their field count", async (context) => {
  useAgentDir(context);
  const ui = await openInteractiveWithoutClosing();
  for (const group of SIGMA_GROUPS) {
    assert.equal(ui.render(100).length, 10, group);
    ui.handleInput("\x1b[C"); // next tab
  }
});

test("an overflowing tab scrolls the window and reports its position on the hint line", async (context) => {
  useAgentDir(context);
  const ui = await openInteractiveWithoutClosing();
  ui.handleInput("\x1b[C"); // Limits has seven fields.
  // Five settings rows follow the tab strip and config path.
  const rows = () => ui.render(100).slice(2, 7);
  assert.match(rows()[0]!, /并发子任务上限/, "starts at the top");

  // The position belongs to the fixed footer, not an extra list row.
  const first = ui.render(100);
  assert.match(first.at(-2)!, /\(1\/7\)/, "the hint line carries the position");
  assert.equal(rows().length, 5);

  for (let i = 0; i < 6; i += 1) ui.handleInput("\x1b[B");
  const body = rows().join("\n");
  assert.match(body, /默认墙钟/, "the window scrolled to keep the selection visible");
  assert.doesNotMatch(body, /\(7\/7\)/, "the overflow row must not be rendered as a list row");
  const last = ui.render(100);
  assert.equal(last.length, first.length, "scrolling never changes the height");
  assert.match(last.at(-2)!, /\(7\/7\)/);
});

/** UI-only fixture: no command/session manager or migration side effects. */
async function openInteractiveWithoutClosing(): Promise<SettingsComponent> {
  let settings = defaultSettings();
  const theme = {
    fg: (_c: string, text: string) => text,
    bg: (_c: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
  return new SigmaSettingsUi({
    theme, configPath: "fixture/pi-sigma.json",
    getSettings: () => settings,
    commit: (next) => { settings = next; return true; },
    getSessionRoles: () => ({}),
    commitSessionRoles: () => true,
    parentModel: () => undefined,
    modelCandidates: () => [],
    requestRender() {}, close() {},
  });
}

test("role overrides are validated field by field, with valid siblings surviving", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    roleDefaultsVersion: 1,
    roles: {
      wizard: { model: "a/b" },
      explorer: { model: "bare-id", thinking: "high" },
      librarian: { model: "acme/catalogue", thinking: "extreme" },
    },
  }), "utf8");
  invalidateSettingsCache();

  const loaded = loadSettings();
  // The unknown role and both bad fields are dropped; the legal siblings stay.
  assert.deepEqual(loaded.settings.roles, {
    explorer: { thinking: "high" },
    librarian: { model: "acme/catalogue" },
  });
  const messages = loaded.warnings.map((warning) => warning.message).join("\n");
  assert.match(messages, /unknown role "wizard"/);
  assert.match(messages, /fully qualified/);
  assert.match(messages, /off, minimal, low, medium, high, xhigh, max/);
  assert.equal(loaded.warnings[0]!.role, undefined);
  assert.equal(loaded.warnings[1]!.role, "explorer");
  assert.equal(loaded.warnings[2]!.role, "librarian");
});

test("a non-object roles value warns instead of throwing", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, roleDefaultsVersion: 1, roles: [] }), "utf8");
  invalidateSettingsCache();
  const loaded = loadSettings();
  assert.deepEqual(loaded.settings.roles, {}, "array roles degrade to no overrides");
});

test("saving replaces a complete document with no temporary files and private POSIX permissions", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  assert.equal(existsSync(path), false, "fixture starts without a file");
  const settings = loadSettings().settings;
  assert.equal(saveSettings(settings), true);
  settings.limits.maxRevives = 5;
  assert.equal(saveSettings(settings), true);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).limits.maxRevives, 5);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp")),
    [],
    "the temporary file must be renamed away, not left visible",
  );
});
