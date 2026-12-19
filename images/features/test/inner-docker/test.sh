#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "dockerd and docker are installed" bash -c 'command -v dockerd && command -v docker'
check "the client runs" bash -c 'docker --version | grep -i "docker version"'
check "the developer is in the docker group" bash -c 'id -nG developer | tr " " "\n" | grep -x docker'

reportResults
