#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[Dojo Init] Error: Node.js (>= 18) is required but not found in PATH." >&2
  exit 1
fi

exec node "${ROOT_DIR}/tools/init.mjs" "$@"
