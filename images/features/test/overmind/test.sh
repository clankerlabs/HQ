#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "overmind runs" overmind --version
check "it is the pinned release" bash -c 'overmind --version | grep -F 2.5.1'

reportResults
