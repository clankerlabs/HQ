#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

# The Dev Containers CLI runs a test as the image's remote user (developer), the harness as root: both work.
as_developer() { if [ "$(id -u)" = 0 ]; then runuser -u developer -- "$@"; else "$@"; fi; }

check "vb runs, at the pinned version" bash -c 'vb --version | grep -F 0.64.0'
check "the developer can run vb" as_developer vb --version

reportResults
