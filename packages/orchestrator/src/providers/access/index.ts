import type { HostSpec } from "../../schema/host.js";

/**
 * THE ACCESS SEAM: how the runner and developers reach a host and its pods.
 * The engine asks this object and never compares `access.provider` with a
 * vendor's name (`tests/no-vendor-branches.test.ts`).
 *
 * Two answers exist: a PRIVATE NETWORK the host and every pod join as devices
 * (`tailscale`), and none (`none`): nobody else reaches the pods over a network
 * of the host's, and the engine reaches the host the way `transport` says (on
 * this machine, or over ssh on its public address).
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
  /**
   * The hosts the network's client reaches from the host and from each pod, host name → why: what
   * `egress hosts` lists for it. A pod's egress proxy resolves them through (container/egress.ts).
   */
  readonly reaches: Readonly<Record<string, string>>;
}

/** What a Tailscale client reaches: its coordination server, its logs and the relays it falls back to. */
export const TAILSCALE_REACHES: Readonly<Record<string, string>> = {
  "controlplane.tailscale.com": "the tailnet's coordination server (Tailscale)",
  "login.tailscale.com": "the tailnet's sign-in and coordination (Tailscale)",
  "log.tailscale.com": "the tailnet client's logs (Tailscale)",
  "*.tailscale.com":
    "the tailnet's relays (derpN.tailscale.com), used when two devices cannot connect directly (Tailscale)",
};

const PROVIDERS: Record<HostSpec["access"]["provider"], AccessProvider> = {
  tailscale: {
    id: "tailscale",
    privateNetwork: true,
    reaches: TAILSCALE_REACHES,
    preflightSecrets: (spec) => {
      const why = "mints tagged pre-auth keys for the host and each container";
      return [
        { ref: spec.access.tailscale?.oauthFrom.clientId, why },
        { ref: spec.access.tailscale?.oauthFrom.clientSecret, why },
      ];
    },
  },
  none: {
    id: "none",
    privateNetwork: false,
    reaches: {},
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
