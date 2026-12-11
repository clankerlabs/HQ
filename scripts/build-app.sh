#!/usr/bin/env bash
# The build of the web app (apps/client) as one Cloudflare Pages artifact, in apps/client/dist: the Vite
# build, then the Pages worker and its headers, with the worker stamped with this repository's gateway
# origin. Run by a release as its build command (the standard's `buildCommand`, docs/release-pipeline.md):
# no credential is in its environment.
set -euo pipefail

(
  cd apps/client
  pnpm install --frozen-lockfile
  pnpm run build
  test -f dist/index.html
  ls dist/assets/*.js > /dev/null
)

# The checked-in worker is stamped with this replica's gateway origin (replica.json): it is the default
# for a host that is not app.<zone>, such as the project's own pages.dev URL the smoke reads.
origin="$(jq -er .defaultApiOrigin replica.json)"
sed "s|__API_ORIGIN__|${origin}|" apps/client/pages/_worker.js > apps/client/dist/_worker.js
cp apps/client/pages/_headers apps/client/dist/_headers
! grep -q __API_ORIGIN__ apps/client/dist/_worker.js
node --check apps/client/dist/_worker.js
