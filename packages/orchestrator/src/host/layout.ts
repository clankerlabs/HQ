import type { HostSpec } from "../schema/host.js";
import { machineProvider } from "../providers/machine/index.js";

/**
 * Names and paths the host engine derives from a host spec. ONE place, so
 * the host program, the converge script and the container engine
 * agree on one spelling of each.
 */

/** Image pins for the two host-level services, `traefik` and `cloudflared`. */
export const TRAEFIK_IMAGE = "traefik:v3.3.7";
export const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2025.11.1";
/**
 * The same two images by DIGEST: what the host RUNS. A tag is a pointer the
 * registry's owner can move; the digest is the content. The tag constants above stay
 * as they are for the cloud-init pre-pull, whose text is the host's user data (ForceNew,
 * byte-pinned): it only warms the cache, and the compose files and the converge name the
 * digest. Moving a pin: pull the new tag, read its index digest, change tag and digest
 * together (`cloud-init.golden.test.ts` keeps the compose files equal to these).
 */
export const TRAEFIK_IMAGE_PINNED = `${TRAEFIK_IMAGE}@sha256:2cd5cc75530c8d07ae0587c743d23eb30cae2436d07017a5ff78498b1a43d09f`;
export const CLOUDFLARED_IMAGE_PINNED = `${CLOUDFLARED_IMAGE}@sha256:89ee50efb1e9cb2ae30281a8a404fed95eb8f02f0a972617526f8c5b417acae2`;
/**
 * cloudflared's argv on the host network. `--metrics` pinned to loopback: the
 * default binds every interface, which the cloud firewall hides from the
 * internet but not from a tailnet peer (host-diagnostics listed 20241 as a
 * public listener). The converge recreates a container whose argv
 * differs, so the line reaches hosts started before it.
 */
export const CLOUDFLARED_ARGS =
  "tunnel --no-autoupdate --metrics 127.0.0.1:20241 run";
/** The host's own tunnel client and the Caddy of `caddy-direct`, by container name. */
export const CLOUDFLARED_CONTAINER = "cloudflared";
export const CADDY_CONTAINER = "caddy";
/**
 * The second tunnel client of a host that serves a gateway CLUSTER (`gateway.cluster`): it runs the
 * tunnel the gateway's name points at, beside the host's own. It has its own container name, its own
 * token file and its own loopback metrics port (both clients are on the host network, and two
 * listeners cannot share a port).
 */
export const CLOUDFLARED_GATEWAY_CONTAINER = "cloudflared-gateway";
export const CLOUDFLARED_GATEWAY_ARGS =
  "tunnel --no-autoupdate --metrics 127.0.0.1:20242 run";
/**
 * The tunnel client's own container flags: no capability (it dials out and
 * binds nothing below 1024), nothing gained through a setuid program, a
 * read-only root with one scratch directory, and process and memory ceilings.
 * Part of the converge's recreate decision (a label holds their hash), so a
 * host that started before them takes them on its next converge.
 */
export const CLOUDFLARED_FLAGS =
  "--cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp --pids-limit 256 --memory 256m --memory-swap 256m";
/**
 * The edge proxy of `ingress.provider: caddy-direct`, pinned the same way (tag and index digest,
 * read from the registry for `2.10.2`). It is pulled by the converge on first use, never by cloud-init,
 * whose text is the host's byte-pinned user data.
 */
export const CADDY_IMAGE = "caddy:2.10.2";
export const CADDY_IMAGE_PINNED = `${CADDY_IMAGE}@sha256:c3d7ee5d2b11f9dc54f947f68a734c84e9c9666c92c88a7f30b9cba5da182adb`;
/**
 * Caddy's container flags: it binds 80 and 443 and nothing else, so one capability; nothing gained
 * through a setuid program, a read-only root (its certificates are the one writable mount), and
 * process and memory ceilings. Part of the converge's recreate decision, as the tunnel client's.
 */
export const CADDY_FLAGS =
  "--cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true --read-only --tmpfs /tmp --tmpfs /config --pids-limit 512 --memory 512m --memory-swap 512m";
/**
 * The Tailscale client of `ingress.provider: tailnet` (the gateway's own device, `providers/ingress/tailnet.ts`),
 * pinned by tag and index digest (read from the registry for `v1.106.6`; amd64, arm64, arm, 386), at or above the
 * release the hybrid post-quantum key exchange needs (`tailscale-pin.ts`). Pulled by the converge on first use.
 */
const TAILSCALE_IMAGE = "ghcr.io/tailscale/tailscale:v1.106.6";
export const TAILSCALE_IMAGE_PINNED = `${TAILSCALE_IMAGE}@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45`;
/** The gateway's device container, and the Docker volume that keeps its node key across restarts. */
export const TAILNET_CONTAINER = "tailnet-gateway";
export const TAILNET_STATE_VOLUME = "tailnet-gateway-state";
/**
 * The device container's own flags: no capability (userspace networking needs none: it opens no tun
 * device and publishes no port), nothing gained through a setuid program, a read-only root with one
 * scratch directory, and process and memory ceilings. Part of the converge's recreate decision.
 */
export const TAILNET_FLAGS =
  "--cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp --pids-limit 256 --memory 256m --memory-swap 256m";

/**
 * Pulumi LOGICAL names — the URN segment. Fixed, spec-independent, and
 * unrelated to any pre-factory stack: a host is built FRESH by this program
 * (legacy NAMES survive through `namePrefix`, legacy STATE never
 * does). Renaming one here re-keys the resource on every existing host stack
 * (a create + a delete on the next `up`), so treat this list as frozen.
 * `programLogicalNames(spec)` is the closed set for ONE spec; the engine
 * refuses a stack holding any resource outside it (`assertStackOwned`).
 */
export interface LogicalNames {
  sshKey: string;
  firewall: string;
  server: string;
  tunnel: string;
  tunnelConfig: string;
  tunnelSecret: string;
  /**
   * The tunnel a gateway CLUSTER shares (`gateway.cluster`; declared by the host that owns it, see
   * `gatewayTunnelRole`): its own tunnel, secret and configuration, apart from the host's tunnel.
   */
  gatewayTunnel: string;
  gatewayTunnelConfig: string;
  gatewayTunnelSecret: string;
  /** The gateway's DNS record — kept as `host-gateway-dns` across the gateway rewrite for Pulumi resource continuity: it is the SAME protected CNAME the earlier version answered on (the gateway's hostname), never recreated. */
  gatewayRecord: string;
  /** The static public address of a host whose cloud gives an instance a changing one. */
  address: string;
  /** The wildcard record of a DNS provider that publishes one per zone. */
  wildcardRecord: string;
  r2: (name: string) => string;
  upstash: (name: string) => string;
}

export function logicalNames(): LogicalNames {
  return {
    sshKey: "host-ssh-key",
    firewall: "host-firewall",
    server: "host",
    tunnel: "host-tunnel",
    tunnelConfig: "host-tunnel-config",
    tunnelSecret: "host-tunnel-secret",
    gatewayTunnel: "host-gateway-tunnel",
    gatewayTunnelConfig: "host-gateway-tunnel-config",
    gatewayTunnelSecret: "host-gateway-tunnel-secret",
    gatewayRecord: "host-gateway-dns",
    address: "host-address",
    wildcardRecord: "host-wildcard-dns",
    r2: (name) => `r2-${name}`,
    upstash: (name) => `upstash-${name}`,
  };
}

/** Every logical name the host program can declare for `spec` — nothing else belongs in its stack. */
export function programLogicalNames(spec: HostSpec): Set<string> {
  const n = logicalNames();
  return new Set([
    n.sshKey,
    n.firewall,
    n.server,
    n.tunnel,
    n.tunnelConfig,
    n.tunnelSecret,
    // The shared gateway tunnel belongs to the host that owns it; no other host's stack holds one.
    ...(gatewayTunnelRole(spec) === "owner"
      ? [n.gatewayTunnel, n.gatewayTunnelConfig, n.gatewayTunnelSecret]
      : []),
    n.gatewayRecord,
    n.address,
    n.wildcardRecord,
    ...spec.dns.zones.slice(1).map((_, i) => `${n.wildcardRecord}-${i + 2}`),
    ...spec.resources.r2.map((b) => n.r2(b.name)),
    // An `existing` database is not a stack resource — no logical name.
    // (`"existing" in d` rather than schema/host.ts's `isExistingUpstash`:
    // that module imports PULUMI_PROJECT from here, and a value import back
    // would be a cycle.)
    ...spec.resources.upstash
      .filter((d) => !("existing" in d))
      .map((d) => n.upstash(d.name)),
  ]);
}

/**
 * CLOUD names: what the provider sees. `{namePrefix}-…` everywhere, unconditionally. A host whose
 * `namePrefix` is `example` renders `example-key`, `example-firewall` and `example` (the server AND the
 * tunnel). The prefix is part of the spec, so a name is changed there and nowhere else.
 */
export function cloudNames(spec: HostSpec) {
  return {
    sshKey: `${spec.namePrefix}-key`,
    firewall: `${spec.namePrefix}-firewall`,
    server: spec.namePrefix,
    tunnel: spec.namePrefix,
    /** Only a host with a gateway cluster has one (`gatewayTunnelRole`). */
    gatewayTunnel: spec.gateway ? gatewayTunnelName(spec.gateway.host) : "",
    upstashDatabase: (name: string, explicit?: string) =>
      explicit ?? `${spec.namePrefix}-${name}`,
  };
}

/**
 * What a host does about the tunnel a gateway cluster shares (`gateway.cluster.tunnelOwner`). The
 * public name of ONE gateway points at ONE tunnel; every host that serves the gateway runs a client
 * of it, and Cloudflare sends each request to a client that is up.
 *
 *   - `none`: the cluster names no tunnel owner (or the host has no cluster, or runs no gateway): the
 *     host renders exactly what it always did, the gateway's name on the host's own tunnel.
 *   - `owner`: `tunnelOwner` names this host. It declares the shared tunnel and the gateway's DNS
 *     record, and runs a client of the tunnel beside its own.
 *   - `replica`: `tunnelOwner` names another host. It declares no tunnel and no record for the
 *     gateway; its converge runs a client of the owner's tunnel.
 *
 * Every host of the gateway names the same owner, as it names the same bucket and key. Read from the
 * spec alone (no ingress vendor): whether the ingress can carry a shared tunnel is the ingress
 * provider's answer (`providers/ingress`).
 */
export type GatewayTunnelRole = "none" | "owner" | "replica";

export function gatewayTunnelRole(
  spec: Pick<HostSpec, "gateway"> & { id?: string },
): GatewayTunnelRole {
  const gw = spec.gateway;
  const owner = gw?.cluster?.tunnelOwner;
  if (!gw || gw.remote || owner === undefined) return "none";
  return owner === spec.id ? "owner" : "replica";
}

/**
 * The name of the tunnel one gateway shares, derived from the gateway's public name alone, so the
 * owner (which creates it) and every replica (which looks it up) spell it the same without either
 * spec naming it: `gateway-api-acme-example` for `api.acme.example`.
 */
export function gatewayTunnelName(gatewayHost: string): string {
  return `gateway-${gatewayHost.replace(/\./g, "-")}`;
}

/**
 * The label every image the engine ships carries (images/base/Dockerfile, apps/gateway/Dockerfile).
 * On a machine the engine does not own, only images with it are pruned.
 */
export const ENGINE_IMAGE_LABEL = "replicator.image";

/**
 * The on-host directory Traefik's static config, the dynamic route directory
 * and the compose files live in: `/opt/factory` on a server, a folder of the
 * user's on their own machine (the machine provider says which). The container
 * engine writes each container's route file into `${hostDir}/dynamic/`
 * and Traefik's bind mounts point there.
 */
export function hostDir(spec: HostSpec): string {
  return machineProvider(spec).hostDir(spec);
}

/**
 * Whether the host's container engine remaps user ids (`security.userns`). One reading of the
 * spec for the converge, the ingress sections and the tests; absent means `off`.
 */
export function hostUserns(spec: HostSpec): "remap" | "off" {
  return spec.security?.userns ?? "off";
}

/**
 * The shell that prints the first host id of the range the engine remaps container ids to
 * (what a container's root is on the host): the `dockremap` entry of `/etc/subuid`. The
 * converge and every pod script read it the same way.
 */
export const USERNS_BASE_PROBE = `awk -F: '$1 == "dockremap" { print $2; exit }' /etc/subuid`;

/**
 * The Tailscale device name the host joins under: its `id`, which is what
 * `docs/hosts.md` says `id` names. Converge preserves a correctly named node
 * and repairs a joined node that drifted to a suffixed device name.
 */
export function tailscaleHostname(spec: HostSpec): string {
  return spec.id;
}

/** The DNS ownership tag every factory-written record carries. */
export function dnsOwnerTag(spec: HostSpec): string {
  return `managed-by=factory/${spec.id}`;
}
