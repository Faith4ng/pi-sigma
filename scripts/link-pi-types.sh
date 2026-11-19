#!/usr/bin/env bash
# Expose the installed pi packages to this repo's module resolution.
#
# Why: sigma's runtime imports @earendil-works/*, which only exist inside the
# pi installation (`<install root>/releases/<version>/node_modules/
# @earendil-works/`). Node resolves those at runtime because pi loads the
# extension from its own tree, but `tsc` cannot — which silently
# turned 17 "cannot find module" errors into expected noise and, worse, hid real
# type errors behind that veil (`main.ts:481` 'signal' was one of them).
#
# Symlinks, not copies: a copy would freeze the .d.ts against one pi version and
# drift from the running binary, which is exactly the thing we want to detect.
# node_modules/ is gitignored, so nothing here lands in the repo.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# pi is a managed install (npm is no longer the distribution channel): the
# active version is recorded in `current-version` and the packages sit next to
# each other under `releases/<version>/node_modules/@earendil-works/`. Reading
# that pointer keeps this script correct across pi upgrades instead of pinning
# a version or a package manager.
install_root="${PI_MANAGED_INSTALL_ROOT:-$HOME/.pi/agent/install}"
version="$(cat "$install_root/current-version")"
packages="$install_root/releases/$version/node_modules/@earendil-works"
outer="$packages/pi-coding-agent"
[ -d "$outer" ] || { echo "link-pi-types: no pi install at $outer" >&2; exit 1; }

dest="$root/node_modules/@earendil-works"
mkdir -p "$dest"
ln -sfn "$outer" "$dest/pi-coding-agent"
for pkg in "$packages"/*; do
  [ -d "$pkg" ] || continue
  name="$(basename "$pkg")"
  [ "$name" != pi-ai ] || continue
  ln -sfn "$pkg" "$dest/$name"
done

# Match pi's extension loader for both Node and tsc. Re-export the installed
# view when present; older releases use the installed pi-ai package directly.
view="$outer/dist/core/extensions/pi-ai-extension-view.js"
[ -f "$view" ] || view=""
if [ -n "$view" ] || [ -d "$packages/pi-ai" ]; then
  node --input-type=module - "$dest/pi-ai" "$view" "$packages/pi-ai" <<'NODE'
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const [dest, view, pkg] = process.argv.slice(2);
const packageName = "@earendil-works/pi-ai";
const shimVersion = "0.0.0-local-extension-view-shim";
const shimFiles = ["package.json", "index.js", "index.d.ts"];
if (!isAbsolute(dest) || !dest.endsWith(`/node_modules/${packageName}`)) {
  throw new Error(`Refusing unexpected alias destination: ${dest}`);
}
const current = lstatSync(dest, { throwIfNoEntry: false });
if (current?.isSymbolicLink()) {
  // Never write through a symlink into pi's install.
  unlinkSync(dest);
} else if (current) {
  if (!current.isDirectory()) throw new Error(`Refusing to replace a non-package pi-ai alias at ${dest}`);
  const manifest = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
  if (manifest?.name !== packageName || manifest.private !== true) {
    throw new Error(`Refusing to overwrite a non-local pi-ai package at ${dest}`);
  }
  if (!view) {
    // ln -sfn would create a nested link inside the shim. Remove only our
    // marked adapter and refuse extra files before unlinking anything in it.
    const entries = readdirSync(dest, { withFileTypes: true });
    if (manifest.version !== shimVersion || entries.some((entry) =>
      !shimFiles.includes(entry.name) || (!entry.isFile() && !entry.isSymbolicLink()))) {
      throw new Error(`Refusing to replace an unrecognized pi-ai shim at ${dest}`);
    }
    for (const entry of entries) unlinkSync(join(dest, entry.name));
    rmdirSync(dest);
  }
}
if (!view) {
  symlinkSync(pkg, dest);
  process.exit(0);
}
mkdirSync(dest, { recursive: true });
// Older local adapters symlinked these files directly to the installed view.
// Replace those links, never truncate their targets when regenerating.
for (const name of shimFiles) {
  const file = join(dest, name);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(file);
}
writeFileSync(join(dest, "package.json"), JSON.stringify({
  name: packageName, version: shimVersion,
  private: true, type: "module", main: "./index.js", types: "./index.d.ts",
  exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
}, null, 2) + "\n");
writeFileSync(join(dest, "index.js"), `export * from ${JSON.stringify(pathToFileURL(view).href)};\n`);
writeFileSync(join(dest, "index.d.ts"), `export * from ${JSON.stringify(view)};\n`);
NODE
fi

echo "link-pi-types: $(cd "$dest" && ls -1 | tr '\n' ' ')"
echo "linked from:   $outer"
