#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Requires Linux x86_64' >&2; exit 1; }
export TMPDIR="$PWD/.tmp/blender"
install="$PWD/.dojo/blender"
mkdir -p "$TMPDIR" "$install"
name=blender-4.5.17-linux-x64
sha=b7d09d1aa7c346fed1e56390e815dbf1589d47324734fbad9e2007fe75ca0b8d
if [[ ! -f "$install/$name/.ready" ]]; then
  work=$(mktemp -d "$TMPDIR/setup.XXXXXXXX")
  trap 'rm -rf "$work"' EXIT
  for mirror in https://mirrors.aliyun.com/blender https://download.blender.org; do
    if curl --fail --silent --show-error --location --connect-timeout 15 --max-time 600 \
      "$mirror/release/Blender4.5/$name.tar.xz" -o "$work/archive.tar.xz" && \
      echo "$sha  $work/archive.tar.xz" | sha256sum -c -; then
      tar -xJf "$work/archive.tar.xz" -C "$install"
      # Mounted workspaces can briefly report zero-length shared libraries after extraction.
      for delay in 1 2 4 8 16; do
        "$install/$name/blender" --version >/dev/null 2>&1 && break
        sleep "$delay"
      done
      "$install/$name/blender" --version
      touch "$install/$name/.ready"
      break
    fi
  done
  [[ -f "$install/$name/.ready" ]] || exit 1
fi
if [[ ! -x "$install/venv/bin/python" ]]; then
  python3 -m venv "$install/venv"
fi
"$install/venv/bin/python" -m pip install --disable-pip-version-check 'mcp==1.30.0'
bash tools/blender/run.sh verify
