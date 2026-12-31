#!/usr/bin/env bash
# tsx, pinned. See claude-code/install.sh for the protocol.
set -euo pipefail

version="${VERSION:?the version option is empty}"
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "tsx: the version is exact (x.y.z), got $version" >&2
  exit 1
}
command -v pnpm >/dev/null || {
  echo "tsx: pnpm is not in this image (the factory base image carries Node and pnpm)" >&2
  exit 1
}

tools="${FACTORY_TOOLS_DIR:-/opt/factory/tools}"
pnpm add --global --global-dir "$tools" --global-bin-dir /usr/local/bin "tsx@${version}"
store="$(cd / && pnpm store path)"
rm -rf /root/.cache/pnpm "$(dirname "$store")"
chmod -R a+rX "$tools"

tsx --version | grep -F "$version"
