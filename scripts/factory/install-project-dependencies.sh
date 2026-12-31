#!/usr/bin/env bash
set -euo pipefail

# Provision runs inside a persistent repo volume. A clean lockfile install is
# correct for CI, but repeating it on every container recreate turns a restart
# during bootstrap into another cold install.
#
# The site is the only process that must start before the bootstrap marker.
# Treat its existing Astro tree as reusable, even when it predates the stamp
# file. A full repair of a persistent partial tree can take longer than
# the whole provision gate; the public HTTP 200 gate is the authority that
# the resulting site is actually usable.

# pnpm at the version package.json pins. A base image from before corepack was
# enabled has no `pnpm` on PATH: corepack itself (it ships with Node) runs it.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    command pnpm "$@"
  else
    corepack pnpm "$@"
  fi
}

STAMP_DIR=".factory/dependency-stamps"
mkdir -p "$STAMP_DIR"

fingerprint() {
  sha256sum "$@" | sha256sum | awk '{print $1}'
}

# The direct dependencies package.json names that the tree does not link, one line (empty: all there).
# A tree can hold its binary and still miss a dependency the lockfile now names: the shared package's
# scope was renamed, the volume kept the old link, and the site's dev server never started because it
# could not resolve its own config's import. Having the binary is not being usable.
missing_dependencies() {
  node -e '
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const missing = names.filter((n) => !fs.existsSync(path.join(dir, "node_modules", n)));
    process.stdout.write(missing.join(" "));
  ' "$1"
}

install_tree() {
  local name="$1"
  local dir="$2"
  local required="$3"
  local stamp="$STAMP_DIR/$name.sha256"
  shift 3

  local current missing=""
  current="$(fingerprint "$@")"
  [ -e "$required" ] && missing="$(missing_dependencies "$dir")"
  if [ -s "$stamp" ] \
    && [ "$(cat "$stamp")" = "$current" ] \
    && [ -e "$required" ] && [ -z "$missing" ]; then
    echo "dependencies current: $name"
    return 0
  fi

  if [ -e "$required" ] && [ -z "$missing" ]; then
    echo "dependencies usable; skipping repair: $name"
    printf '%s\n' "$current" >"$stamp"
    return 0
  fi

  if [ -n "$missing" ]; then
    echo "dependency tree for $name lacks: $missing; installing from the lockfile"
  elif [ -d "$dir/node_modules" ]; then
    echo "dependency tree incomplete for $name; replacing it with a clean lockfile install"
  else
    echo "installing dependencies from lockfile: $name"
  fi
  (
    cd "$dir"
    pnpm install --frozen-lockfile
  )

  printf '%s\n' "$current" >"$stamp"
}

install_tree site apps/site apps/site/node_modules/.bin/astro \
  apps/site/package.json apps/site/pnpm-lock.yaml

# The root workspace is useful to a developer after login, but it is not
# needed by the Procfile's public site. Never make container readiness wait on
# its large development dependency tree.
if [ -d node_modules ]; then
  echo "root workspace dependencies are not part of bootstrap"
else
  echo "root workspace dependency tree is absent; leaving it for an explicit developer install"
fi

exit 0
