// Verify this repository is registered as a pi path-source package and that no
// leftovers of the old symlink+copy deployment are still in place.
//
// A stale copy under <agentDir>/extensions is not cosmetic: pi deduplicates
// resources by canonical path (package-manager.js toResolvedPaths), so the copy
// and the package entry are two distinct files and the extension registers twice.
//
// Usage: node scripts/check-install.mjs <repoRoot> <agentRoot>

import { existsSync, readFileSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const [repoRoot, agentRoot] = process.argv.slice(2);
if (!repoRoot || !agentRoot) {
  console.error("usage: node scripts/check-install.mjs <repoRoot> <agentRoot>");
  process.exit(2);
}

const failures = [];
const ok = (msg) => console.log(`  ok    ${msg}`);
const bad = (msg) => {
  console.log(`  FAIL  ${msg}`);
  failures.push(msg);
};

// 1. The manifest must still point at an existing extension entry.
const manifestPath = join(repoRoot, "package.json");
if (!existsSync(manifestPath)) {
  bad(`missing ${manifestPath}`);
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entries = manifest?.pi?.extensions;
  if (!Array.isArray(entries) || entries.length === 0) {
    bad("package.json declares no pi.extensions array");
  } else {
    for (const entry of entries) {
      const abs = resolve(repoRoot, entry);
      if (existsSync(abs)) ok(`entry ${entry} exists`);
      else bad(`declared entry ${entry} does not exist`);
    }
  }
}

// 2. User settings must list this repository as a package source.
const settingsPath = join(agentRoot, "settings.json");
if (!existsSync(settingsPath)) {
  bad(`missing ${settingsPath}`);
} else {
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  // Relative sources resolve against the directory of the settings file.
  const resolved = packages.map((source) =>
    typeof source === "string"
      ? resolve(agentRoot, source.replace(/^~(?=$|\/)/, homedir()))
      : source,
  );
  const index = resolved.indexOf(repoRoot);
  if (index >= 0) ok(`registered as package source: ${packages[index]}`);
  else bad(`settings.packages does not point at ${repoRoot} (got: ${packages.join(", ") || "empty"})`);
}

// 3. Nothing from the symlink+copy deployment may remain in the extensions dir.
const staleArtifacts = [
  join(agentRoot, "extensions", "pi-sigma.ts"),
  join(agentRoot, "extensions", "pi-sigma-runtime"),
];
for (const stale of staleArtifacts) {
  let stat = null;
  try {
    stat = lstatSync(stale);
  } catch {
    ok(`no stale artifact: ${stale}`);
    continue;
  }
  const kind = stat.isSymbolicLink() ? "symlink" : "file";
  bad(`stale ${kind} still present: ${stale} (would double-register the extension)`);
}

if (failures.length > 0) {
  console.error(`\nInstall check failed with ${failures.length} problem(s).`);
  process.exit(1);
}
console.log("\nInstall check passed.");
