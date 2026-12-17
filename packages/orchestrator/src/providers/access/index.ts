import type { HostSpec } from "../../schema/host.js";

/**
 * THE ACCESS SEAM: how the runner and developers reach a host and its pods.
 * The engine asks this object and never compares `access.provider` with a
 * vendor's name (`tests/no-vendor-branches.test.ts`).
 *
 * Three answers exist: a PRIVATE NETWORK the host and every pod join as devices
 * (`tailscale`), plain ssh on the host's public address (`ssh-direct`), and the
 * owner at the machine itself, with no network (`local`).
 * What a private network needs is one vendor's today — minting join keys,
 * joining the runner, a device per pod (`./tailscale.ts`, `host/tailnet.ts`,
 * `container/tailscale.ts`) — so a second one is a provider to write there,
 * behind this same question, not a new branch in the engine.
 */
export interface AccessProvider {
  readonly id: HostSpec["access"]["provider"];
  /** The host and each pod join a private network as devices; the runner joins it to reach them. */
  readonly privateNetwork: boolean;
  /** The secret references this way of reaching machines needs, with why (for the preflight report). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
}

const PROVIDERS: Record<HostSpec["access"]["provider"], AccessProvider> = {
  tailscale: {
    id: "tailscale",
    privateNetwork: true,
    preflightSecrets: (spec) => {
      const why = "mints tagged pre-auth keys for the host and each container";
      return [
        { ref: spec.access.tailscale?.oauthFrom.clientId, why },
        { ref: spec.access.tailscale?.oauthFrom.clientSecret, why },
      ];
    },
  },
  "ssh-direct": {
    id: "ssh-direct",
    privateNetwork: false,
    preflightSecrets: () => [],
  },
  // The owner at the machine itself (`compute.provider: local`): a pod's shell is opened through the
  // engine on this machine, so there is no network to join and nothing to store.
  local: {
    id: "local",
    privateNetwork: false,
    preflightSecrets: () => [],
  },
};

export function accessProvider(spec: {
  access: { provider: HostSpec["access"]["provider"] };
}): AccessProvider {
  return PROVIDERS[spec.access.provider];
}

/** Does this host put its machines on a private network? */
export function usesPrivateNetwork(spec: {
  access: { provider: HostSpec["access"]["provider"] };
}): boolean {
  return accessProvider(spec).privateNetwork;
}
