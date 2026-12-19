#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "python3 runs" python3 --version
check "venv works" bash -c 'cd /tmp && python3 -m venv v && v/bin/python --version'
check "pip is installed" python3 -m pip --version

reportResults
