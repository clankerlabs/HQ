#!/usr/bin/env bash
# The Playwright MCP server and its Chromium, pinned. See claude-code/install.sh for the protocol.
set -euo pipefail

version="${VERSION:?the version option is empty}"
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "preview-browser: the version is exact (x.y.z), got $version" >&2
  exit 1
}
command -v pnpm >/dev/null || {
  echo "preview-browser: pnpm is not in this image (the factory base image carries Node and pnpm)" >&2
  exit 1
}
[ -f /opt/factory/preview-filter.js ] || {
  echo "preview-browser: /opt/factory/preview-filter.js is not in this image (the factory base image carries it)" >&2
  exit 1
}

tools="${FACTORY_TOOLS_DIR:-/opt/factory/tools}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/opt/factory/browsers}"
export DEBIAN_FRONTEND=noninteractive

pnpm add --global --global-dir "$tools" --global-bin-dir /usr/local/bin "@playwright/mcp@${version}"
ln -sfn "$(find "$tools" -maxdepth 4 -path '*/@playwright/mcp')" /opt/factory/playwright-mcp
test -f /opt/factory/playwright-mcp/cli.js
cd /opt/factory/playwright-mcp
node "$(dirname "$(node -p 'require.resolve("playwright-core/package.json")')")/cli.js" install --with-deps chromium
store="$(cd / && pnpm store path)"
rm -rf /var/lib/apt/lists/* /root/.cache/pnpm "$(dirname "$store")"
chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" "$tools"

# The launcher edits the server's tool list at run time; it fails the build if the server no longer
# has the shape it patches.
node /opt/factory/preview-filter.js --check /opt/factory/playwright-mcp/cli.js
