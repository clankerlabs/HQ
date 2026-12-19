#!/usr/bin/env bash
# PostgreSQL 15 from Debian bookworm.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends postgresql-15 postgresql-client-15
rm -rf /var/lib/apt/lists/*
test -x /usr/lib/postgresql/15/bin/postgres
