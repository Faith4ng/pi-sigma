#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
agent_root="${PI_AGENT_DIR:-$HOME/.pi/agent}"
extensions_dir="$agent_root/extensions"
runtime_source="$repo_root/runtime"
runtime_target="$extensions_dir/pi-sigma-runtime"
bootstrap_source="$repo_root/bootstrap/pi-sigma.ts"
bootstrap_target="$extensions_dir/pi-sigma.ts"
stamp="$(date +%Y%m%d-%H%M%S)-$$"

mkdir -p "$extensions_dir"

backup_existing() {
  local target="$1"
  local label="$2"
  if [[ ! -e "$target" && ! -L "$target" ]]; then
    return
  fi
  local backup="${TMPDIR:-/tmp}/${label}-before-link-${stamp}"
  mv "$target" "$backup"
  printf 'Backed up %s to %s\n' "$target" "$backup"
}

if [[ -L "$runtime_target" && "$(readlink -f "$runtime_target")" == "$runtime_source" ]]; then
  printf 'Runtime link already correct: %s\n' "$runtime_target"
else
  backup_existing "$runtime_target" "pi-sigma-runtime"
  ln -s "$runtime_source" "$runtime_target"
  printf 'Linked %s -> %s\n' "$runtime_target" "$runtime_source"
fi

if [[ -f "$bootstrap_target" ]] && cmp -s "$bootstrap_source" "$bootstrap_target"; then
  printf 'Bootstrap already current: %s\n' "$bootstrap_target"
else
  backup_existing "$bootstrap_target" "pi-sigma-bootstrap"
  cp "$bootstrap_source" "$bootstrap_target"
  chmod 0644 "$bootstrap_target"
  printf 'Installed bootstrap: %s\n' "$bootstrap_target"
fi

if [[ "$(readlink -f "$runtime_target")" != "$runtime_source" ]]; then
  printf 'Runtime link verification failed\n' >&2
  exit 1
fi
if ! cmp -s "$bootstrap_source" "$bootstrap_target"; then
  printf 'Bootstrap verification failed\n' >&2
  exit 1
fi

printf 'Pi Sigma runtime installation verified. Run /reload in Pi.\n'
