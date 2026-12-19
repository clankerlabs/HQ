#!/usr/bin/env bash
# docker-ce from Docker's apt repository, the key checked against Docker's published fingerprint.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pin="$here/sources.json"
user="${_REMOTE_USER:-developer}"

key="$(jq -er '.apt.docker.key' "$pin")"
fpr="$(jq -er '.apt.docker.fingerprint' "$pin")"
source="$(jq -er '.apt.docker.source' "$pin")"

install -m 0755 -d /etc/apt/keyrings
curl -fsSL "$key" -o /etc/apt/keyrings/docker.asc
test "$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | awk -F: '/^fpr/{print $10; exit}')" = "$fpr"
test "$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | grep -c '^pub:')" = 1
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] $source" > /etc/apt/sources.list.d/docker.list

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends docker-ce
rm -rf /var/lib/apt/lists/*
if id "$user" >/dev/null 2>&1; then usermod -aG docker "$user"; fi
command -v dockerd docker >/dev/null
