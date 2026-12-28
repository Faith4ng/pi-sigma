import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultSettings,
  invalidateSettingsCache,
  loadSettings,
  normalizeRoleOverrides,
  saveSettings,
  withRoleAxis,
  type SettingsWarning,
} from "../../runtime/sigma/settings.ts";
import { tempDir, test } from "../temp-dir.ts";

// Synthetic fixtures only; every load/save names an isolated file explicitly.
const legacy = {
  explorer: { model: "opencode-go/glm-5.3-flash", thinking: "max" },
  librarian: { model: "opencode-go/glm-5.3-flash", thinking: "max" },
  fixer: { model: "openai-codex/gpt-5.6-sol", thinking: "high" },
};

function fixture(document: unknown): string {
  const path = join(tempDir("sigma-role-migration-"), "pi-sigma.json");
  writeFileSync(path, JSON.stringify(document));
  return path;
}

function readDocument(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("defaultSettings is empty and marked, but the first missing-file load imports legacy pins atomically", () => {
  assert.deepEqual(defaultSettings().roles, {});
  assert.equal(defaultSettings().roleDefaultsVersion, 1);
  const dir = tempDir("sigma-role-new-");
  const path = join(dir, "nested", "pi-sigma.json");
  const first = loadSettings(path);
  assert.deepEqual(first.settings.roles, legacy);
  assert.equal(first.settings.version, 1);
  assert.equal(first.settings.roleDefaultsVersion, 1);
  assert.deepEqual(first.warnings, []);
  assert.deepEqual(readDocument(path), first.settings);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, "nested")), ["pi-sigma.json"]);
  const original = readFileSync(path, "utf8");
  assert.deepEqual(loadSettings(path), first);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("legacy migration preserves each valid user axis and seeds only uncovered axes", () => {
  const path = fixture({
    version: 1,
    roles: {
      explorer: { model: "custom/explorer" },
      librarian: { thinking: "off" },
      fixer: { model: "custom/fixer", thinking: "minimal" },
    },
  });
  const loaded = loadSettings(path);
  const expected = {
    explorer: { model: "custom/explorer", thinking: "max" },
    librarian: { model: legacy.librarian.model, thinking: "off" },
    fixer: { model: "custom/fixer", thinking: "minimal" },
  };
  assert.deepEqual(loaded.settings.roles, expected);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(readDocument(path), { version: 1, roles: expected, roleDefaultsVersion: 1 });
});

test("invalid user axes are diagnosed and do not block migration of missing defaults", () => {
  const path = fixture({
    version: 1,
    roles: {
      explorer: { model: "bare-id", thinking: "off" },
      librarian: { model: "custom/library", thinking: "extreme" },
      fixer: { model: "custom/fixer:high", thinking: "low" },
    },
  });
  const loaded = loadSettings(path);
  assert.deepEqual(loaded.settings.roles, {
    explorer: { model: legacy.explorer.model, thinking: "off" },
    librarian: { model: "custom/library", thinking: "max" },
    fixer: { model: legacy.fixer.model, thinking: "low" },
  });
  assert.equal(loaded.warnings.length, 3);
  assert.deepEqual(readDocument(path).roles, loaded.settings.roles);
});

test("migration retains all unrelated raw fields, unknown roles and unknown role fields", () => {
  const original = {
    version: 1,
    language: "future-language",
    roles: {
      explorer: { model: "custom/explorer", futureAxis: { keep: [1, "two"] } },
      futureRole: { model: "future/model", opaque: true },
    },
    limits: { maxActiveChildren: 900, futureLimit: 42 },
    supervision: null,
    panes: ["future-shape"],
    notifications: { stalledPush: "future-value" },
    futureGroup: { nested: { enabled: false } },
    constructor: { preserve: true },
  };
  const path = fixture(original);
  const loaded = loadSettings(path);
  assert.equal(loaded.settings.limits.maxActiveChildren, 32);
  assert.equal(loaded.settings.supervision.stalledMs, defaultSettings().supervision.stalledMs);
  assert.equal(loaded.settings.language, "zh");
  assert.deepEqual(readDocument(path), {
    ...original,
    roles: {
      ...original.roles,
      explorer: { ...original.roles.explorer, thinking: "max" },
      librarian: legacy.librarian,
      fixer: legacy.fixer,
    },
    roleDefaultsVersion: 1,
  });
  assert.match(loaded.warnings.map((item) => item.message).join("\n"), /unknown role "futureRole"/);
});

test("clearing migrated axes or all defaults persists without resurrecting legacy pins", (context) => {
  context.after(invalidateSettingsCache);
  const path = fixture({ version: 1 });
  let settings = loadSettings(path).settings;
  settings = withRoleAxis(settings, "explorer", "model", undefined);
  settings = withRoleAxis(settings, "fixer", "thinking", undefined);
  assert.equal(saveSettings(settings, path), true);
  const cleared = loadSettings(path).settings;
  assert.deepEqual(cleared.roles.explorer, { thinking: "max" });
  assert.deepEqual(cleared.roles.fixer, { model: legacy.fixer.model });
  assert.equal(saveSettings({ ...cleared, roles: {} }, path), true);
  assert.deepEqual(loadSettings(path).settings.roles, {});
  assert.equal(readDocument(path).roleDefaultsVersion, 1);
  assert.equal(saveSettings(defaultSettings(), path), true);
  assert.deepEqual(loadSettings(path).settings.roles, {});
});

test("marked documents never reimport defaults, even when an axis is invalid", () => {
  const path = fixture({ version: 1, roleDefaultsVersion: 1, roles: { explorer: { model: "bad" } } });
  const original = readFileSync(path, "utf8");
  const loaded = loadSettings(path);
  assert.deepEqual(loaded.settings.roles, {});
  assert.equal(loaded.warnings.length, 1);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("bad JSON, bad document versions and unsupported migration markers are never overwritten", () => {
  const cases = [
    "{broken json",
    "null",
    "[]",
    JSON.stringify({ version: 2, roles: {} }),
    JSON.stringify({ version: "1", roles: {} }),
    JSON.stringify({ roles: {} }),
    ...[null, 0, 2, "1"].map((roleDefaultsVersion) => JSON.stringify({ version: 1, roleDefaultsVersion, roles: {} })),
  ];
  const dir = tempDir("sigma-role-invalid-");
  for (const [index, text] of cases.entries()) {
    const path = join(dir, `${index}.json`);
    writeFileSync(path, text);
    const loaded = loadSettings(path);
    assert.deepEqual(loaded.settings.roles, {});
    assert.equal(loaded.settings.roleDefaultsVersion, 1);
    assert.equal(loaded.warnings.length, 1);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

test("an existing-file migration write failure keeps the original and warns on every retry", (context) => {
  const path = fixture({ version: 1, roles: { explorer: { thinking: "off" } }, keep: "raw" });
  const original = readFileSync(path, "utf8");
  // Fail the final atomic replacement independently of its UUID temp name and
  // without relying on chmod/root behavior. Keep the original file readable.
  const rename = fs.renameSync;
  context.mock.method(fs, "renameSync", (source, destination) => {
    if (destination === path) throw new Error("synthetic replacement failure");
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const loaded = loadSettings(path);
    assert.deepEqual(loaded.settings.roles, { ...legacy, explorer: { ...legacy.explorer, thinking: "off" } });
    assert.equal(loaded.settings.roleDefaultsVersion, 1);
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0].message, /could not be rewritten.*file was not updated.*next load will migrate again/);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(readDocument(path).roleDefaultsVersion, undefined);
  }
});

test("a new-file migration write failure still returns seeded effective values with a warning", () => {
  const dir = tempDir("sigma-role-new-failure-");
  const blocker = join(dir, "not-a-directory");
  writeFileSync(blocker, "synthetic blocker");
  const loaded = loadSettings(join(blocker, "pi-sigma.json"));
  assert.deepEqual(loaded.settings.roles, legacy);
  assert.equal(loaded.warnings.length, 1);
  assert.match(loaded.warnings[0].message, /file was not updated/);
  assert.equal(readFileSync(blocker, "utf8"), "synthetic blocker");
});

test("normalizeRoleOverrides is reusable and never seeds session overrides", () => {
  const warnings: SettingsWarning[] = [];
  assert.deepEqual(normalizeRoleOverrides({
    explorer: { model: " custom/model ", thinking: "off" },
    librarian: { model: " custom/model:high ", thinking: "max" },
    fixer: { model: "bare", thinking: "invalid" },
    unknown: { thinking: "low" },
  }, warnings, "synthetic-session"), {
    explorer: { model: "custom/model", thinking: "off" },
    librarian: { thinking: "max" },
  });
  assert.equal(warnings.length, 4);
  assert.ok(warnings.every((warning) => warning.message.includes("synthetic-session")));
  for (const value of [null, [], "bad", {}]) assert.deepEqual(normalizeRoleOverrides(value), {});
});
