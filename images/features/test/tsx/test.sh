#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

# The Dev Containers CLI runs a test as the image's remote user (developer), the harness as root: both work.
as_developer() { if [ "$(id -u)" = 0 ]; then runuser -u developer -- "$@"; else "$@"; fi; }

check "tsx runs, at the pinned version" bash -c 'tsx --version | grep -F 4.20.6'
check "tsx runs a TypeScript file as the developer" as_developer bash -c 'cd /tmp && echo "const n: number = 2; console.log(n * 21)" > t.ts && tsx t.ts | grep -x 42'

reportResults
