import type { HostSpec } from "../schema/host.js";
import {
  APT_PINNED_KEY_FUNCTION,
  INSTALL_DOCKER,
  INSTALL_TAILSCALE,
} from "./apt-sources.js";
import { CLOUDFLARED_IMAGE, TRAEFIK_IMAGE, hostDir } from "./layout.js";

/**
 * The FIRST-BOOT script for a fresh Hetzner host. Deliberately minimal
 * Base packages, Docker and tailscaled (each from its apt
 * repository, the key checked against a pinned fingerprint: apt-sources.ts),
 * the two service images — and NOTHING that is a secret or that changes later.
 *
 * Why so little:
 *   - `userData` is ForceNew on hcloud.Server, and it is an ignored input of
 *     the host program (providers/ignored-inputs.ts), so an edit to this text
 *     reaches NEW servers only and never replaces a running one. Traefik
 *     config, sysbox, image tags all change over a host's life, so they live
 *     in the idempotent SSH converge (converge.ts) and this script stays
 *     small.
 *   - It carries no Tailscale OAuth client and no tunnel token. Hetzner user
 *     data is readable from the server's metadata endpoint by anything on the
 *     box and is stored in Pulumi state as a plain input; a tagged pre-auth
 *     key minted on the runner and delivered over SSH (access/tailscale.ts,
 *     converge.ts) is scoped to one join and expires.
 * The output is a plain string (no pulumi.Output): with no secret inside it
 * there is nothing to interpolate, and a plain string is what makes the
 * golden test (test/cloud-init.golden.test.ts) possible.
 */
export function renderCloudInit(spec: HostSpec): string {
  const dir = hostDir(spec);
  return `#!/bin/bash
# Host first-boot (orchestrator host ${spec.id}). Minimal on purpose:
# everything that can change lives in \`orchestrator host converge\`.
set -euo pipefail
exec > >(tee /var/log/factory-init.log) 2>&1

echo "=== orchestrator host ${spec.id}: cloud-init starting ==="

# ── Base packages ─────────────────────────────────────────────────────────────
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl jq ca-certificates gnupg

# ── Repository keys: each is checked against a pinned fingerprint before apt trusts it ──
${APT_PINNED_KEY_FUNCTION}

# ── Docker, from its apt repository ───────────────────────────────────────────
${INSTALL_DOCKER}

# ── Tailscale (daemon only — the join happens at converge with a runner-minted key) ──
${INSTALL_TAILSCALE}

# ── Host layout ───────────────────────────────────────────────────────────────
mkdir -p ${dir}/dynamic
docker network inspect traefik-public >/dev/null 2>&1 || docker network create traefik-public

# ── Warm the service images so the first converge is fast ─────────────────────
docker pull ${TRAEFIK_IMAGE} || true
docker pull ${CLOUDFLARED_IMAGE} || true

echo "=== orchestrator host ${spec.id}: cloud-init complete ==="
`;
}
