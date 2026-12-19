#!/usr/bin/env bash
# overmind, pinned by sources.json (both architectures, a checksum each).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pin="$here/sources.json"
arch="$(dpkg --print-architecture)"
url="$(jq -er --arg a "$arch" '.files.overmind[$a].url' "$pin")"
sha256="$(jq -er --arg a "$arch" '.files.overmind[$a].sha256' "$pin")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/overmind.gz" "$url"
echo "${sha256}  $work/overmind.gz" | sha256sum -c -
gunzip "$work/overmind.gz"
install -m 0755 "$work/overmind" /usr/local/bin/overmind
overmind --version
