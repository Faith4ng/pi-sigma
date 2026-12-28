#!/bin/sh
# npm receives this path only from the allowlisted Sigma Fixer executor.
exec "${PI_GATE_NPM_NODE:?pi-gate: trusted Node executable is missing}" "${0%/*}/npm-script-shell.mjs" "$@"
