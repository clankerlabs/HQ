#!/usr/bin/env bash
# The job `gateway` of ci.yml as one command, for the check cache (docs/check-cache.md): the same steps in the
# same order, in a tree with no more installed than the job installs; a test holds the two equal.
set -euo pipefail
(
  cd apps/gateway
  pnpm install --frozen-lockfile
  pnpm run knip
  pnpm run check:types
  pnpm test
)
pnpm install --frozen-lockfile --ignore-scripts --filter ./packages/coordinator --filter ./packages/hq
(cd packages/coordinator && pnpm test)
(cd packages/hq && pnpm test)
