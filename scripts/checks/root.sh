#!/usr/bin/env bash
# The job `test` of ci.yml as one command, for the check cache (docs/check-cache.md): the same steps in the
# same order (a test holds the two equal). Run it through like-github.sh, which gives it
# the pipeline's surroundings.
set -euo pipefail
# The suites skip what these two provide when they are missing, and a skipped test is not a passed one.
export LOOPBACK_REQUIRED=1

pnpm install --frozen-lockfile
pnpm run check:lockfile
pnpm run lint
pnpm run knip
pnpm run check:format
pnpm run check:types
export PNPM_HOME="${PNPM_HOME:-$HOME/pnpm-global}"
mkdir -p "$PNPM_HOME"
export PATH="$PNPM_HOME:$PATH"
[ "$(devcontainer --version 2>/dev/null || true)" = 0.89.0 ] || pnpm add --global @devcontainers/cli@0.89.0
[ "$(devcontainer --version)" = 0.89.0 ]
pnpm test
pnpm run test:net
