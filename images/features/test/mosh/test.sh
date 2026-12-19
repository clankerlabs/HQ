#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "mosh-server is installed" command -v mosh-server
check "the UTF-8 locale mosh needs is the Feature's" test "$LC_ALL" = C.UTF-8

reportResults
