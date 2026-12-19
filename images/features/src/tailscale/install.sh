#!/usr/bin/env bash
# Tailscale from its stable apt repository. The repository key is checked against Tailscale's
# published fingerprint (the primary key) before apt is told to trust it, and the source line is
# written from sources.json, not downloaded: nothing fetched decides what apt trusts.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pin="$here/sources.json"
min="${MINVERSION:?the minVersion option is empty}"

key="$(jq -er '.apt.tailscale.key' "$pin")"
fpr="$(jq -er '.apt.tailscale.fingerprint' "$pin")"
source="$(jq -er '.apt.tailscale.source' "$pin")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL "$key" -o "$work/tailscale.gpg"
test "$(gpg --show-keys --with-colons "$work/tailscale.gpg" | awk -F: '/^fpr/{print $10; exit}')" = "$fpr"
test "$(gpg --show-keys --with-colons "$work/tailscale.gpg" | grep -c '^pub:')" = 1
install -m 0644 "$work/tailscale.gpg" /usr/share/keyrings/tailscale-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] $source" > /etc/apt/sources.list.d/tailscale.list

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends tailscale iptables
rm -rf /var/lib/apt/lists/*

have="$(dpkg-query -W -f='${Version}' tailscale)"
if [ "$(printf '%s\n%s\n' "$min" "$have" | sort -V | head -n1)" != "$min" ]; then
  echo "tailscale $have is older than $min: the image needs a Tailscale that has the hybrid post-quantum key exchange" >&2
  exit 1
fi
command -v iptables ip6tables >/dev/null
echo "tailscale $have (minimum $min)"
