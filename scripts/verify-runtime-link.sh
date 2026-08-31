#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
agent_root="${PI_AGENT_DIR:-$HOME/.pi/agent}"
runtime_target="$agent_root/extensions/pi-sigma-runtime"
bootstrap_target="$agent_root/extensions/pi-sigma.ts"

if [[ ! -L "$runtime_target" ]]; then
  printf 'Expected a runtime symlink: %s\n' "$runtime_target" >&2
  exit 1
fi
if [[ "$(readlink -f "$runtime_target")" != "$repo_root/runtime" ]]; then
  printf 'Runtime link points elsewhere: %s -> %s\n' "$runtime_target" "$(readlink -f "$runtime_target")" >&2
  exit 1
fi
if ! cmp -s "$repo_root/bootstrap/pi-sigma.ts" "$bootstrap_target"; then
  printf 'Bootstrap differs from tracked source: %s\n' "$bootstrap_target" >&2
  exit 1
fi

printf 'Tracked runtime and live Pi installation are in sync.\n'
