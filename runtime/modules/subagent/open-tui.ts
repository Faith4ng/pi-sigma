import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Use the /open-tui extension Pi actually loaded from a user package. A
 * checkout in the workspace, an uninstalled package left on disk, or a
 * same-named project command must never add executable code to a child.
 */
export function parentOpenTui(pi: Pick<ExtensionAPI, "getCommands"> | undefined): string | undefined {
  try {
    const info = pi?.getCommands?.().find(cmd => cmd.name === "open-tui" && cmd.source === "extension")?.sourceInfo;
    if (info?.scope !== "user" || info.origin !== "package" || !info.baseDir || !isAbsolute(info.baseDir)) return;
    const { baseDir, path } = info;
    if (!isAbsolute(path)) return;
    const manifest = JSON.parse(readFileSync(join(baseDir, "package.json"), "utf8"));
    if (manifest?.name !== "pi-open-tui" || !Array.isArray(manifest.pi?.extensions)) return;
    if (manifest.pi.extensions.some((file: unknown) => typeof file === "string" && resolve(baseDir, file) === path)) {
      return path;
    }
  } catch {
    // Optional UI. A retiring Pi API or unreadable install leaves the native TUI intact.
  }
  return undefined;
}

/** Recheck just before launch, since the package can disappear during pane creation. */
export function openTuiArgs(entry?: string): string[] {
  try {
    if (entry && statSync(entry).isFile()) return ["-e", entry];
  } catch { /* fall back to native Pi */ }
  return [];
}
