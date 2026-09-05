#!/usr/bin/env bash
# Verify this repository is registered as a pi path-source package and that no
# leftovers of the old symlink+copy deployment are still in place.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec node "$(dirname "${BASH_SOURCE[0]}")/check-install.mjs" "$repo_root" "${PI_AGENT_DIR:-$HOME/.pi/agent}"
