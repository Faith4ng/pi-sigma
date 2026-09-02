#!/usr/bin/env bash
# Type-check the whole tree.
#
# Why this exists: the runtime gives us no type checking at all (`node --test`
# only strips types), so a reference to a name that does not exist ships green
# and explodes in the user's face — exactly what happened to `/live`, which threw
# `alive is not defined` for every case except "exactly one active child"
# (runtime/live-viewer.ts, caught only by hand).
#
# `TS2307` for @earendil-works/* is expected and filtered: pi's own packages
# live in the global install and resolve at runtime; vendoring their .d.ts here
# would freeze the tree against one pi version. Everything else is a hard failure.
set -uo pipefail
out="$(node_modules/.bin/tsc -p tsconfig.json --noEmit 2>&1 || true)"
total=$(printf '%s\n' "$out" | grep -c 'error TS' || true)
noise=$(printf '%s\n' "$out" | grep 'error TS2307' | grep -c '@earendil-works/' || true)
real=$((total - noise))
printf '%s\n' "$out" | grep 'error TS' | grep -v 'error TS2307' || true
echo "typecheck: ${real} real error(s), ${noise} expected unresolved-pi-module error(s)"
[ "$real" -eq 0 ]
