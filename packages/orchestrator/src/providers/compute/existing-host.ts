import * as pulumi from "@pulumi/pulumi";
import {
  APT_PINNED_KEY_FUNCTION,
  INSTALL_DOCKER,
  INSTALL_TAILSCALE,
  TAILSCALE_VERSION_FUNCTIONS,
} from "../../host/apt-sources.js";
import { TAILSCALE_MIN_VERSION } from "../../tailscale-pin.js";
import type { ProviderContext } from "../context.js";

/**
 * `compute.provider: existing-host` — a VM the owner already runs (Ubuntu
 * 24.04, root SSH). No Pulumi resource at all: the engine declares nothing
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
  const eh = ctx.spec.compute.existingHost;
  if (ctx.spec.compute.provider !== "existing-host" || !eh)
    throw new Error(
      "declareExistingHost needs `compute.provider: existing-host`",
    );
  return { serverIp: pulumi.output(eh.address), sshUser: eh.sshUser };
}

/** The packages the converge must install itself when there was no cloud-init. */
export const EXISTING_HOST_BOOTSTRAP = `
# ── existing-host bootstrap (no cloud-init ran here) ─────────────────────────
export DEBIAN_FRONTEND=noninteractive
${APT_PINNED_KEY_FUNCTION}
${TAILSCALE_VERSION_FUNCTIONS}
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq curl jq ca-certificates gnupg
${INSTALL_DOCKER.replace(/^/gm, "  ")}
fi
# Missing, or older than the hybrid post-quantum key exchange needs: installed (or updated) from the stable repository.
if ! command -v tailscale >/dev/null 2>&1 || ! version_at_least "$(tailscale_version)" ${TAILSCALE_MIN_VERSION}; then
  apt-get update -qq && apt-get install -y -qq curl ca-certificates gnupg
${INSTALL_TAILSCALE.replace(/^/gm, "  ")}
fi
`;
