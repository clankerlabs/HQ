#!/usr/bin/env bash
# run-local-ci, pinned. See claude-code/install.sh for the protocol.
set -euo pipefail

version="${VERSION:?the version option is empty}"
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "local-ci: the version is exact (x.y.z), got $version" >&2
  exit 1
}
command -v pnpm >/dev/null || {
  echo "local-ci: pnpm is not in this image (the factory base image carries Node and pnpm)" >&2
  exit 1
}

tools="${FACTORY_TOOLS_DIR:-/opt/factory/tools}"
pnpm add --global --global-dir "$tools" --global-bin-dir /usr/local/bin "run-local-ci@${version}"
store="$(cd / && pnpm store path)"
rm -rf /root/.cache/pnpm "$(dirname "$store")"
chmod -R a+rX "$tools"

command -v local-ci >/dev/null
