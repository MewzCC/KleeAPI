#!/usr/bin/env bash
set -euo pipefail
umask 077
klee_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$klee_root/scripts/resolve-node.sh"
klee_node="$(resolve_klee_node "$klee_root")"
export PATH="$(dirname -- "$klee_node"):$PATH"
cd -- "$klee_root"
if [[ $# -eq 0 ]]; then
  exec "$klee_node" scripts/manager.mjs start --detach --no-browser
elif [[ $# -eq 1 && "$1" == '--foreground' ]]; then
  exec "$klee_node" scripts/manager.mjs start --no-browser
else
  printf '%s\n' 'Usage: bash ./Start-Manager.sh [--foreground]' >&2
  exit 1
fi
