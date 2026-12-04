#!/usr/bin/env bash
set -euo pipefail
umask 077
klee_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$klee_root/scripts/resolve-node.sh"
klee_node="$(resolve_klee_node "$klee_root")"
cd -- "$klee_root"
exec "$klee_node" scripts/manager.mjs status "$@"
