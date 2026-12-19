#!/usr/bin/env bash
# The Antigravity CLI, pinned by sources.json (one version, one URL and one SHA-512 per architecture;
# bumped with scripts/bump-antigravity-pin.mjs and named in the release notes). The CLI updates
# itself in the background; AGY_CLI_DISABLE_AUTO_UPDATE (the Feature's containerEnv) turns that off,
# because pinned means pinned. The binary is about 320 MB unpacked.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pin="$here/sources.json"
user="${_REMOTE_USER:-developer}"

arch="$(dpkg --print-architecture)"
version="$(jq -er '.files.antigravity.version' "$pin")"
url="$(jq -er --arg a "$arch" '.files.antigravity[$a].url' "$pin")"
sha512="$(jq -er --arg a "$arch" '.files.antigravity[$a].sha512' "$pin")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/agy.tar.gz" "$url"
echo "${sha512}  $work/agy.tar.gz" | sha512sum -c -
mkdir "$work/agy"
tar -xzf "$work/agy.tar.gz" -C "$work/agy" antigravity
install -m 0755 "$work/agy/antigravity" /usr/local/bin/agy

# It runs as the developer and as root before the layer is kept.
if id "$user" >/dev/null 2>&1; then
  setpriv --reuid="$user" --regid="$user" --init-groups \
    env -i HOME="$(getent passwd "$user" | cut -d: -f6)" PATH="$PATH" AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version | grep -F "$version"
fi
AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version | grep -F "$version"
rm -rf /root/.gemini /root/.cache/antigravity
if id "$user" >/dev/null 2>&1; then
  home="$(getent passwd "$user" | cut -d: -f6)"
  rm -rf "$home/.gemini" "$home/.cache/antigravity"
fi
