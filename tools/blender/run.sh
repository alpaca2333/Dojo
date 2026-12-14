#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export TMPDIR="$PWD/.tmp/blender"
mkdir -p "$TMPDIR"
python=.dojo/blender/venv/bin/python
if [[ ! -x $python ]]; then
  echo 'Run bash tools/blender/setup.sh first' >&2
  exit 1
fi
exec "$python" tools/blender/bridge.py "$@"
