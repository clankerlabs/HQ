#!/usr/bin/env bash
# Claude Code: `claude` and `claude-agent-acp`, pinned. Runs as root at build time (the Dev Container
# Features protocol: options arrive as upper-case variables, `_REMOTE_USER` names the developer).
# The package manager and Node come with the base image; nothing here is read at run time.
# The chat signs Claude in through the ACP adapter's own CLI (`claude-agent-acp --cli`): a bump of
# `acpVersion` re-records apps/gateway/test/fixtures/login-transcripts/. Claude Code is 2.1.331 or later:
# from there it opens an MCP server with `server/discover` (revision 2026-07-28) and no `initialize`, and a
# bump of `version` re-records apps/gateway/test/fixtures/mcp-clients/.
set -euo pipefail

version="${VERSION:?the version option is empty}"
acp="${ACPVERSION:?the acpVersion option is empty}"
exact='^[0-9]+\.[0-9]+\.[0-9]+$'
[[ $version =~ $exact && $acp =~ $exact ]] || {
  echo "claude-code: versions are exact (x.y.z), got $version and $acp" >&2
  exit 1
}
command -v pnpm >/dev/null || {
  echo "claude-code: pnpm is not in this image (the factory base image carries Node and pnpm)" >&2
  exit 1
}

tools="${FACTORY_TOOLS_DIR:-/opt/factory/tools}"
# A tool's own install script runs only when named here: nothing else executes at build time.
pnpm add --global --global-dir "$tools" --global-bin-dir /usr/local/bin \
  --allow-build=@anthropic-ai/claude-code \
  "@anthropic-ai/claude-code@${version}" "@agentclientprotocol/claude-agent-acp@${acp}"
store="$(cd / && pnpm store path)"
rm -rf /root/.cache/pnpm "$(dirname "$store")"
chmod -R a+rX "$tools"

claude --version | grep -F "$version"
command -v claude-agent-acp >/dev/null
