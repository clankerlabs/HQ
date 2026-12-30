#!/usr/bin/env bash
# PostgreSQL 15 from Debian bookworm.
set -euo pipefail

. /etc/os-release
[ "${VERSION_CODENAME:-}" = bookworm ] || {
  echo "postgres: this Feature installs PostgreSQL 15 from Debian 12 (bookworm), and the image is ${PRETTY_NAME:-not known}: use a bookworm image, or run the database as a service of a compose file" >&2
  exit 1
}

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends postgresql-15 postgresql-client-15
rm -rf /var/lib/apt/lists/*
test -x /usr/lib/postgresql/15/bin/postgres
