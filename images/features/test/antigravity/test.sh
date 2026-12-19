#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

# The Dev Containers CLI runs a test as the image's remote user (developer), the harness as root: both work.
as_developer() { if [ "$(id -u)" = 0 ]; then runuser -u developer -- "$@"; else "$@"; fi; }

# The Feature's own install.sh already refuses a binary that is not the pinned version (the pin file is
# not in the container a test runs in), so a test checks that a version is reported at all.
check "agy runs and reports a version" bash -c 'agy --version | grep -E "[0-9]+\.[0-9]+\.[0-9]+"'
check "the developer can run agy" as_developer agy --version
check "the CLI does not update itself" test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true

reportResults
