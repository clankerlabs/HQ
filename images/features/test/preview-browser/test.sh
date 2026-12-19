#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

# The Dev Containers CLI runs a test as the image's remote user (developer), the harness as root: both work.
as_developer() { if [ "$(id -u)" = 0 ]; then runuser -u developer -- "$@"; else "$@"; fi; }

check "the Playwright MCP server is where the launcher looks" test -f /opt/factory/playwright-mcp/cli.js
check "Chromium is in the fixed directory" bash -c 'ls "$PLAYWRIGHT_BROWSERS_PATH" | grep -q chromium'
check "the developer reads it" as_developer bash -c 'ls "$PLAYWRIGHT_BROWSERS_PATH" | grep -q chromium'
check "the launcher's filter still fits the server" node /opt/factory/preview-filter.js --check /opt/factory/playwright-mcp/cli.js

reportResults
