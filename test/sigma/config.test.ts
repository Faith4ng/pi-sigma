import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";
import {
  blockedNotifyLimit,
  blockedRepeatMs,
  cardPreviewLineCount,
  defaultTimeoutSeconds,
  doneGraceMs,
  egressTrust,
  finishedPaneTtlMs,
  interruptPushEnabled,
  maxActiveChildren,
  maxAttempts,
  maxRevives,
  modelFallbackBudget,
  reuseConfig,
  stalledPushEnabled,
  stalledPushLimit,
  stalledThresholdMs,
  stalledThresholdMsFor,
  trustedEgressCidrs,
} from "../../runtime/sigma/config.ts";
import {
  DEFAULT_SETTINGS,
  currentSettings,
  defaultSettings,
  invalidateSettingsCache,
  loadSettings,
  saveSettings,
  settingsPath,
} from "../../runtime/sigma/settings.ts";
import { tempDir, test } from "../temp-dir.ts";

function useAgentDir(context: TestContext): string {
  const dir = tempDir("sigma-config-agent-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSettingsCache();
  context.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSettingsCache();
  });
  return dir;
}

test("without a settings file every accessor answers with its default", (context) => {
  useAgentDir(context);
  assert.equal(maxActiveChildren(), 3);
  assert.equal(maxAttempts(), 3);
  assert.equal(maxRevives(), 3);
  assert.deepEqual(modelFallbackBudget(), { cap: 2 });
  assert.deepEqual(reuseConfig(), { maxSessionsPerRole: 2, windowMinutes: 120 });
  assert.equal(defaultTimeoutSeconds(), 1800);
  assert.equal(stalledThresholdMs(), 180_000);
  assert.equal(stalledThresholdMsFor("explorer"), 180_000);
  assert.equal(stalledThresholdMsFor("librarian"), 180_000);
  assert.equal(stalledThresholdMsFor("fixer"), 300_000, "fixer keeps its own budget");
  assert.equal(doneGraceMs(), 30_000);
  assert.equal(finishedPaneTtlMs(), 300_000);
  assert.equal(stalledPushEnabled(), true);
  assert.equal(stalledPushLimit(), 2);
  assert.equal(interruptPushEnabled(), true);
  assert.equal(blockedRepeatMs(), 300_000);
  assert.equal(blockedNotifyLimit(), 6);
  assert.deepEqual(currentSettings().librarian.searchBackends, [{ tool: "mcp__exa__web_search_exa" }]);
  assert.equal(egressTrust(), "");
  assert.equal(trustedEgressCidrs(), "");
  assert.equal(cardPreviewLineCount(), 1);
});

test("environment variables no longer configure anything", (context) => {
  useAgentDir(context);
  const env = {
    PI_SIGMA_TAB_TTL_MS: "1",
    PI_SIGMA_STALLED_MS: "1",
    PI_SIGMA_STALLED_MS_FIXER: "1",
    PI_SIGMA_DONE_GRACE_MS: "1",
    PI_SIGMA_CARD_LINES: "9",
    PI_SIGMA_STALLED_PUSH: "0",
    PI_SIGMA_INTERRUPT_PUSH: "0",
    PI_SIGMA_STALLED_PUSH_LIMIT: "99",
    PI_SIGMA_BLOCKED_REPEAT_MS: "1",
    PI_SIGMA_BLOCKED_NOTIFY_LIMIT: "99",
    PI_SIGMA_WEB_PROVIDER: "tavily",
    PI_SIGMA_EGRESS_TRUST: "proxy",
    PI_SIGMA_TRUSTED_EGRESS_CIDRS: "10.0.0.0/8",
    PI_SIGMA_MODEL_FALLBACKS: "off",
    PI_SIGMA_REUSE_MAX_PER_ROLE: "99",
    PI_SIGMA_REUSE_WINDOW_MINUTES: "99",
  };
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateSettingsCache();
  });

  // The settings file is the only configuration surface: none of these move.
  assert.equal(finishedPaneTtlMs(), 300_000);
  assert.equal(stalledThresholdMs(), 180_000);
  assert.equal(stalledThresholdMsFor("fixer"), 300_000);
  assert.equal(doneGraceMs(), 30_000);
  assert.equal(cardPreviewLineCount(), 1);
  assert.equal(stalledPushEnabled(), true);
  assert.equal(interruptPushEnabled(), true);
  assert.equal(stalledPushLimit(), 2);
  assert.equal(blockedRepeatMs(), 300_000);
  assert.equal(blockedNotifyLimit(), 6);
  assert.deepEqual(currentSettings().librarian.searchBackends, [{ tool: "mcp__exa__web_search_exa" }]);
  assert.equal(egressTrust(), "");
  assert.equal(trustedEgressCidrs(), "");
  assert.deepEqual(modelFallbackBudget(), { cap: 2 });
  assert.deepEqual(reuseConfig(), { maxSessionsPerRole: 2, windowMinutes: 120 });
});

test("a saved value reaches the runtime without a reload", (context) => {
  useAgentDir(context);
  const settings = loadSettings().settings;
  settings.panes.finishedPaneTtlMs = 15_000;
  settings.supervision.stalledMs = 45_000;
  settings.notifications.stalledPush = false;
  settings.limits.modelFallbacks = 0;
  settings.librarian.searchBackends = [{ tool: "mcp__docs__search" }];
  settings.display.cardLines = 5;
  assert.equal(saveSettings(settings, settingsPath()), true);

  assert.equal(finishedPaneTtlMs(), 15_000);
  assert.equal(stalledThresholdMs(), 45_000);
  assert.equal(stalledThresholdMsFor("fixer"), 300_000, "the other budget is untouched");
  assert.equal(stalledPushEnabled(), false);
  assert.deepEqual(modelFallbackBudget(), { cap: 0 });
  assert.deepEqual(currentSettings().librarian.searchBackends, [{ tool: "mcp__docs__search" }]);
  assert.equal(cardPreviewLineCount(), 5);
});

test("the file is written whole, so it documents every knob and its value", (context) => {
  const dir = useAgentDir(context);
  const settings = defaultSettings();
  settings.display.cardLines = 7;
  saveSettings(settings, settingsPath());

  const written = JSON.parse(readFileSync(`${dir}/pi-sigma.json`, "utf8"));
  // Every group is present, so a distributor or a hand editor can see the
  // entire surface rather than guessing at key names.
  for (const group of ["limits", "supervision", "panes", "notifications", "librarian", "display"]) {
    assert.ok(written[group], `${group} must be written`);
  }
  assert.equal(written.display.cardLines, 7);
  assert.equal(written.version, 1);
  assert.deepEqual(loadSettings().settings, settings);
});

test("a saved file round-trips and defaults are complete", (context) => {
  useAgentDir(context);
  const settings = defaultSettings();
  saveSettings(settings, settingsPath());
  assert.deepEqual(loadSettings().settings, settings, "the written document reloads identically");
  // The shipped defaults and the written document agree key for key.
  assert.deepEqual(loadSettings().settings, DEFAULT_SETTINGS);
});

test("a broken document falls back to defaults instead of crashing", (context) => {
  useAgentDir(context);
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });

  writeFileSync(path, "{ not json", "utf8");
  invalidateSettingsCache();
  const broken = loadSettings();
  assert.deepEqual(broken.settings, DEFAULT_SETTINGS);
  assert.equal(broken.warnings.length, 1);

  writeFileSync(path, JSON.stringify({ version: 2 }), "utf8");
  invalidateSettingsCache();
  assert.deepEqual(loadSettings().settings, DEFAULT_SETTINGS);

  writeFileSync(path, JSON.stringify({ version: 1, panes: { finishedPaneTtlMs: -5 } }), "utf8");
  invalidateSettingsCache();
  assert.equal(loadSettings().settings.panes.finishedPaneTtlMs, 0, "clamped, not rejected");
});

test("reuseConfig returns a fresh object so managers cannot share state", (context) => {
  useAgentDir(context);
  const first = reuseConfig();
  first.windowMinutes = 999;
  assert.equal(reuseConfig().windowMinutes, 120, "a mutation must not leak into the next caller");
  assert.notEqual(reuseConfig(), reuseConfig());
});

test("the runtime layer never reads the disk on a hot path", (context) => {
  const dir = useAgentDir(context);
  loadSettings();
  writeFileSync(`${dir}/pi-sigma.json`, "{ corrupted", "utf8");
  // The cache answers, so a per-repaint caller never pays for a stat or a parse.
  assert.equal(cardPreviewLineCount(), 1);
});

test("invalidateSettingsCache re-reads the file from disk", (context) => {
  const dir = useAgentDir(context);
  const settings = defaultSettings();
  settings.display.cardLines = 4;
  saveSettings(settings, settingsPath());
  assert.equal(cardPreviewLineCount(), 4);

  // Simulate a hand edit followed by a reload.
  const onDisk = JSON.parse(readFileSync(`${dir}/pi-sigma.json`, "utf8"));
  onDisk.display.cardLines = 9;
  writeFileSync(`${dir}/pi-sigma.json`, JSON.stringify(onDisk), "utf8");
  assert.equal(cardPreviewLineCount(), 4, "still the cached value");

  invalidateSettingsCache();
  assert.equal(cardPreviewLineCount(), 9, "picked up after an explicit reset");
});
