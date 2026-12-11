#!/bin/bash
# Host first-boot (orchestrator host tailnet-only). Minimal on purpose:
# everything that can change lives in `orchestrator host converge`.
set -euo pipefail
exec > >(tee /var/log/factory-init.log) 2>&1

echo "=== orchestrator host tailnet-only: cloud-init starting ==="

# ── Base packages ─────────────────────────────────────────────────────────────
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl jq ca-certificates gnupg

# ── Repository keys: each is checked against a pinned fingerprint before apt trusts it ──
apt_pinned_key() {
  local url="$1" want="$2" keyring="$3" raw home have
  raw=$(mktemp)
  home=$(mktemp -d)
  curl -fsSL "$url" -o "$raw"
  GNUPGHOME="$home" gpg --batch --quiet --import "$raw"
  have=$(GNUPGHOME="$home" gpg --batch --with-colons --fingerprint --list-keys \
    | awk -F: '$1=="pub"{p=1;next} $1=="fpr"&&p{print $10;p=0}')
  if ! printf '%s\n' "$have" | grep -qx "$want"; then
    echo "::error::the key from $url is not the pinned one ($want)" >&2
    GNUPGHOME="$home" gpgconf --kill gpg-agent 2>/dev/null || true
    rm -rf "$raw" "$home"
    return 1
  fi
  install -d -m 0755 "$(dirname "$keyring")"
  GNUPGHOME="$home" gpg --batch --export "$want" > "$keyring"
  chmod 0644 "$keyring"
  GNUPGHOME="$home" gpgconf --kill gpg-agent 2>/dev/null || true
  rm -rf "$raw" "$home"
}

# ── Docker, from its apt repository ───────────────────────────────────────────
apt_pinned_key https://download.docker.com/linux/ubuntu/gpg 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

# ── Tailscale (daemon only — the join happens at converge with a runner-minted key) ──
apt_pinned_key https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg 2596A99EAAB33821893C0A79458CA832957F5868 /usr/share/keyrings/tailscale-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main" \
  > /etc/apt/sources.list.d/tailscale.list
apt-get update -qq
apt-get install -y -qq tailscale
systemctl enable --now tailscaled
tailscale_version() { tailscale version 2>/dev/null | head -n1 || true; }
version_at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }
TS_HAVE=$(tailscale_version)
if ! version_at_least "$TS_HAVE" 1.106; then
  echo "::error::the host's Tailscale (${TS_HAVE:-not installed}) is older than 1.106: this host needs the hybrid post-quantum key exchange. Update it with: apt-get update && apt-get install --only-upgrade tailscale" >&2
  exit 1
fi
echo "tailscale: $TS_HAVE (minimum 1.106)"

# ── Host layout ───────────────────────────────────────────────────────────────
mkdir -p /opt/factory/dynamic
docker network inspect traefik-public >/dev/null 2>&1 || docker network create traefik-public

# ── Warm the service images so the first converge is fast ─────────────────────
docker pull traefik:v3.3.7 || true
docker pull cloudflare/cloudflared:2025.11.1 || true

echo "=== orchestrator host tailnet-only: cloud-init complete ==="
