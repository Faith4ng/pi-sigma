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
  ln -sfn "$pkg" "$dest/$(basename "$pkg")"
done

echo "link-pi-types: $(cd "$dest" && ls -1 | tr '\n' ' ')"
echo "linked from:   $outer"
