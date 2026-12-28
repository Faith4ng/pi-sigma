import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, invalidateSettingsCache, loadSettings, saveSettings } from "../runtime/sigma/settings.ts";

const ownedDirectories = new Set<string>();
// These fixtures are created at module/preload time, before a test context
// exists. Clean up exactly this process's allocations, never a /tmp glob.
process.once("exit", () => {
  for (const directory of ownedDirectories) {
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) { console.error(`isolated agent fixture cleanup failed: ${String(error)}`); process.exitCode = 1; }
  }
});

/**
 * Point the agent dir at a throwaway directory for the whole test process.
 *
 * The settings resolver reads `<agentDir>/pi-sigma.json` on first use, so a
 * developer's real configuration would otherwise leak into every assertion
 * about "the default". Called at module load; the process is short-lived, so
 * there is no restore step. A test that needs a specific document calls this
 * itself inside `useAgentDir`-style helpers.
 */
export function isolateAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sigma-isolate-agent-"));
  ownedDirectories.add(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSettingsCache();
  return dir;
}

/**
 * Rewrite the isolated settings file back to the shipped defaults.
 *
 * Tests that tune a knob through the real save path must call this when they are
 * done; the settings cache is process-wide, so a leftover value would decide the
 * next test's "default".
 */
export function resetSettingsFile(): void {
  const settings = loadSettings().settings;
  Object.assign(settings, structuredClone(DEFAULT_SETTINGS));
  saveSettings(settings);
  invalidateSettingsCache();
}
