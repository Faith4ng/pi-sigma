#!/usr/bin/env bash
# Full Linux verification. For targeted checks on either OS see scripts/check.ts.
#
# Why this exists: pi ships as a managed install, not an npm package, and this
# repository is registered with pi as a *local path* package. npm is therefore
# only needed to install dependencies (`undici`, `typescript`, `@types/node`),
# and verification must not depend on npm's script semantics — including its
# `pre*`/`post*` lifecycle hooks, which run arbitrary shell from package.json.
#
# Order matters:
#   1. role fallbacks are checked (read-only) — a stale generated module fails
#      here instead of being rebuilt silently before the test run;
#   2. type check against the *installed* pi types (`scripts/typecheck.sh`
#      verifies the link points at the version `current-version` names);
#   3. the test suite.
#
# Optional arguments are forwarded to `node --test`, so a focused run is
#   bash scripts/test.sh test/subagent/storage.test.ts
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

node scripts/generate-role-fallbacks.ts --check
bash scripts/typecheck.sh

if [ "$#" -gt 0 ]; then
  node --import ./test/preload.ts --test --test-concurrency=1 "$@"
else
  # Keep the harness tests at the root and include each feature suite.
  shopt -s nullglob
  node --import ./test/preload.ts --test --test-concurrency=1 test/*.test.ts test/*/*.test.ts
fi
