#!/usr/bin/env bash
# The build of the web app (apps/client) as one Cloudflare Pages artifact, in apps/client/dist: the Vite
# build (the app, its Pages worker and the header rules), with the worker stamped with this repository's gateway
# origin. Run by a release as its build command (the standard's `buildCommand`, docs/release-pipeline.md):
# no credential is in its environment.
set -euo pipefail

(
  cd apps/client
  pnpm install --frozen-lockfile
  pnpm run build
  test -f dist/index.html
  ls dist/assets/*.js >/dev/null
)

# The built worker is stamped with this replica's gateway origin (replica.json): it is the default
# for a host that is not app.<zone>, such as the project's own pages.dev URL the smoke reads.
origin="$(jq -er .defaultApiOrigin replica.json)"
sed -i "s|__API_ORIGIN__|${origin}|" apps/client/dist/_worker.js
if grep -q __API_ORIGIN__ apps/client/dist/_worker.js; then
  echo "build-app: the worker still holds the placeholder of the gateway's origin" >&2
  exit 1
fi
node --check apps/client/dist/_worker.js
