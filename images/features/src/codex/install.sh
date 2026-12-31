#!/usr/bin/env bash
# Codex: `codex` and `codex-acp`, pinned. See claude-code/install.sh for the protocol.
set -euo pipefail

version="${VERSION:?the version option is empty}"
acp="${ACPVERSION:?the acpVersion option is empty}"
exact='^[0-9]+\.[0-9]+\.[0-9]+$'
[[ $version =~ $exact && $acp =~ $exact ]] || {
  echo "codex: versions are exact (x.y.z), got $version and $acp" >&2
  exit 1
}
command -v pnpm >/dev/null || {
  echo "codex: pnpm is not in this image (the factory base image carries Node and pnpm)" >&2
  exit 1
}

tools="${FACTORY_TOOLS_DIR:-/opt/factory/tools}"
pnpm add --global --global-dir "$tools" --global-bin-dir /usr/local/bin \
  "@openai/codex@${version}" "@agentclientprotocol/codex-acp@${acp}"
store="$(cd / && pnpm store path)"
rm -rf /root/.cache/pnpm "$(dirname "$store")"
chmod -R a+rX "$tools"

codex --version | grep -F "$version"
command -v codex-acp >/dev/null
