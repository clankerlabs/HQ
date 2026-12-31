import * as pulumi from "@pulumi/pulumi";
import {
  APT_PINNED_KEY_FUNCTION,
  INSTALL_DOCKER,
  INSTALL_TAILSCALE,
  TAILSCALE_VERSION_FUNCTIONS,
} from "../../host/apt-sources.ts";
import { TAILSCALE_MIN_VERSION } from "../../host/tailscale-pin.ts";
import type { ProviderContext } from "../context.ts";

/**
 * `machine.provider: existing` over `transport.provider: ssh` — a server the
 * owner already runs (Ubuntu 24.04, root or a passwordless-sudo login). No Pulumi resource at all: the engine declares nothing
 * it did not create, so `orchestrator host down` cannot delete a customer's
 * server. The same converge script (host/converge.ts) that follows
 * cloud-init on a Hetzner host is the WHOLE provisioning here — it is
 * idempotent and installs what cloud-init would have (docker, tailscaled),
 * which is why cloud-init is kept minimal enough for the two paths to end
 * in the same place.
 */
export interface ExistingHost {
  serverIp: pulumi.Output<string>;
  sshUser: string;
}

export function declareExistingHost(ctx: ProviderContext): ExistingHost {
  const ssh = ctx.spec.transport.ssh;
  if (ctx.spec.machine.provider !== "existing" || !ssh?.address)
    throw new Error(
      "declareExistingHost needs `machine.provider: existing` and `transport.ssh.address`",
    );
  return {
    serverIp: pulumi.output(ssh.address),
    sshUser: ssh.user ?? "root",
  };
}

/** The packages the converge must install itself when there was no cloud-init. */
export const EXISTING_HOST_BOOTSTRAP = `
# ── existing server bootstrap (no cloud-init ran here) ───────────────────────
export DEBIAN_FRONTEND=noninteractive
${APT_PINNED_KEY_FUNCTION}
${TAILSCALE_VERSION_FUNCTIONS}
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq curl jq ca-certificates gnupg
${INSTALL_DOCKER.replace(/^/gm, "  ")}
fi
# A server whose owner put Docker there may lack the two other tools the converge runs.
if ! command -v jq >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq curl jq ca-certificates
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "::error::this server has Docker without its compose plugin: install it (apt-get install docker-compose-plugin with Docker's own packages, docker-compose-v2 with Ubuntu's docker.io) and run this again" >&2
  exit 1
fi
# Missing, or older than the hybrid post-quantum key exchange needs: installed (or updated) from the stable repository.
if ! command -v tailscale >/dev/null 2>&1 || ! version_at_least "$(tailscale_version)" ${TAILSCALE_MIN_VERSION}; then
  apt-get update -qq && apt-get install -y -qq curl ca-certificates gnupg
${INSTALL_TAILSCALE.replace(/^/gm, "  ")}
fi
`;
