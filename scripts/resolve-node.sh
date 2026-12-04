#!/usr/bin/env bash

resolve_klee_node() {
  local base="$1" candidate
  if [[ -n "${KLEE_NODE:-}" ]]; then
    candidate="$KLEE_NODE"
    if [[ "$candidate" != /* || ! -x "$candidate" ]]; then
      printf '%s\n' 'KLEE_NODE must be an absolute path to an executable Node.js >=22.12.0.' >&2
      return 1
    fi
  elif [[ -e "$base/runtime/node" || -f "$base/runtime/Node-SOURCE.json" ]]; then
    candidate="$base/runtime/node"
    if [[ ! -x "$candidate" ]]; then
      printf '%s\n' 'Bundled Node is missing or not executable. Re-extract the complete Linux package with executable permissions.' >&2
      return 1
    fi
  else
    candidate="$(command -v node || true)"
  fi
  if [[ -z "$candidate" ]] || ! "$candidate" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)' >/dev/null 2>&1; then
    printf '%s\n' 'Cannot run Node.js >=22.12.0. Use the package matching your CPU on a supported glibc Linux, or set KLEE_NODE to a compatible executable.' >&2
    return 1
  fi
  printf '%s\n' "$candidate"
}
