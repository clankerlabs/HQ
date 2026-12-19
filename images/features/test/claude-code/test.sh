#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

# The Dev Containers CLI runs a test as the image's remote user (developer), the harness as root: both work.
as_developer() { if [ "$(id -u)" = 0 ]; then runuser -u developer -- "$@"; else "$@"; fi; }

check "claude runs, at the pinned version" bash -c 'claude --version | grep -F 2.1.351'
check "the Agent Client Protocol adapter is on PATH" command -v claude-agent-acp
check "the developer can run claude" as_developer claude --version
check "no credential is baked" bash -c '! find /root /home -maxdepth 3 -name .credentials.json 2>/dev/null | grep -q .'

reportResults
