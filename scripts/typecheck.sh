#!/usr/bin/env bash
# Type-check the whole tree.
#
# Why this exists: the runtime gives us no type checking at all (`node --test`
# only strips types), so a reference to a name that does not exist ships green
# and explodes in the user's face — exactly what happened to `/live`, which threw
# `alive is not defined` for every case except "exactly one active child"
# (runtime/modules/subagent/live-viewer.ts, caught only by hand).
#
# `TS2307` for @earendil-works/* is expected and filtered: pi's own packages
# live in the pi installation and resolve at runtime; vendoring their .d.ts here
# would freeze the tree against one pi version. Everything else is a hard failure.
#
# No package manager is invoked here: the compiler comes from the repo's own
# node_modules/.bin (installed once, by any package manager), and the pi types
# come from the managed install through `scripts/link-pi-types.sh`.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
cd "$root" || exit 1

# A missing compiler must never read as a clean tree. This happened for real:
# `rm -rf node_modules` took tsc with it, the command produced no output at all,
# `grep -c` returned 0, and the script printed "0 real error(s)" and exited 0 —
# the same vacuous-pass class this file exists to catch.
if [ ! -x node_modules/.bin/tsc ]; then
  echo "typecheck: FAIL — node_modules/.bin/tsc is missing; install devDependencies (for example \`npm ci --ignore-scripts\`)" >&2
  exit 1
fi
if [ ! -d node_modules/@earendil-works/pi-coding-agent ]; then
  echo "typecheck: FAIL — pi types are not linked; run \`bash scripts/link-pi-types.sh\` (unresolved @earendil-works/* hides real errors)" >&2
  exit 1
fi

# A link into the *wrong* release is worse than a missing link: TS2307 noise is
# filtered below, so a stale target would type-check against another pi version
# and still print "0 real error(s)". Only the managed-install layout is checked;
# a hand-made link elsewhere keeps the old behaviour instead of failing.
# cd + physical pwd works without GNU readlink; a resolution failure must not
# turn into an empty string that bypasses the version guard.
if ! linked="$(cd ./node_modules/@earendil-works/pi-coding-agent && pwd -P)"; then
  echo "typecheck: FAIL — cannot resolve the pi types directory" >&2
  exit 1
fi
case "$linked" in
  */releases/*/node_modules/@earendil-works/pi-coding-agent)
    linked_version="$(printf '%s' "$linked" | sed -n 's#.*/releases/\([^/]*\)/node_modules/.*#\1#p')"
    version_file="${PI_MANAGED_INSTALL_ROOT:-$HOME/.pi/agent/install}/current-version"
    if ! expected_version="$(cat "$version_file")"; then
      echo "typecheck: FAIL — cannot validate managed pi types: cannot read $version_file" >&2
      exit 1
    fi
    case "$expected_version" in
      ""|*[!a-zA-Z0-9._+-]*)
        echo "typecheck: FAIL — cannot validate managed pi types: invalid current-version in $version_file" >&2
        exit 1
        ;;
    esac
    if [ "$linked_version" != "$expected_version" ]; then
      echo "typecheck: FAIL — pi types are linked to $linked_version but the active install is $expected_version; run \`bash scripts/link-pi-types.sh\`" >&2
      exit 1
    fi
    ;;
esac

set +e
out="$(node_modules/.bin/tsc -p tsconfig.json --noEmit 2>&1)"
status=$?
set -e
if ! printf '%s\n' "$out" | grep -qE 'error TS|^(runtime|scripts|test)/'; then
  # Silence is only acceptable when tsc itself says it is.
  if [ "$status" -ne 0 ]; then
    printf '%s\n' "$out"
    echo "typecheck: FAIL — tsc exited $status without a parseable report (compiler did not run normally)" >&2
    exit 1
  fi
fi
total=$(printf '%s\n' "$out" | grep -c 'error TS' || true)
noise=$(printf '%s\n' "$out" | grep 'error TS2307' | grep -c '@earendil-works/' || true)
real=$((total - noise))
printf '%s\n' "$out" | grep 'error TS' | grep -v 'error TS2307' || true
echo "typecheck: ${real} real error(s), ${noise} expected unresolved-pi-module error(s)"
[ "$real" -eq 0 ]
