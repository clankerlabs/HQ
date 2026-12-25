import type * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import type { DnsTarget } from "../dns/types.js";
import type { HostFiles } from "../../host/files.js";
import {
  CADDY_CONTAINER,
  CADDY_IMAGE_PINNED,
  CLOUDFLARED_CONTAINER,
  CLOUDFLARED_IMAGE_PINNED,
  TAILSCALE_IMAGE_PINNED,
  gatewayTunnelName,
  gatewayTunnelRole,
  hostUserns,
  type GatewayTunnelRole,
} from "../../host/layout.js";
import {
  cloudflaredConverge,
  declareGatewayTunnel,
  declareTunnel,
  fetchTunnelToken,
  findTunnelByName,
  GATEWAY_CONNECTOR,
  tunnelCnameTarget,
  type FetchLike,
} from "./cloudflare-tunnel.js";
import { TAILSCALE_REACHES } from "../access/index.js";
import { tailnetConverge, tailnetConvergeSecret } from "./tailnet.js";
import {
  caddyConverge,
  traefikBehindCaddy,
  traefikUnpublished,
} from "./caddy.js";

/**
 * THE INGRESS SEAM. How web traffic reaches the host is one of these objects;
 * no other file branches on `spec.ingress.provider`
 * (`tests/no-vendor-branches.test.ts`). A new way in (a host that terminates its
 * own TLS, a different tunnel) is one object here, its module beside it, and a
 * row in the schema's `ingress.provider` enum.
 */
export interface IngressProvider {
  readonly id: HostSpec["ingress"]["provider"];
  /** The cloud resources of the host program; `tunnelId` is what DNS points at, when there is one. */
  declare(
    ctx: ProviderContext,
  ): { tunnelId: pulumi.Output<string> } | undefined;
  /** The secret references the ingress needs, with why (for the preflight report and the one-token check). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
  /** What the program's provider for this ingress authenticates with, as environment for the infrastructure binary. */
  programEnv(
    spec: HostSpec,
    get: (ref: string) => string | undefined,
  ): Record<string, string | undefined>;
  /** The infrastructure provider packages the program initialises for this ingress (keys of `providerPins`). */
  providerKeys(spec: HostSpec): string[];
  /** The images this ingress runs on the host beside Traefik, by digest (what `egress hosts` reads the registries from). */
  readonly images: readonly string[];
  /**
   * The hosts this ingress's client reaches at run time (a tunnel's edge, an ACME authority), host name
   * → why: what `egress hosts` lists for it beside the registries of its images.
   */
  reaches(spec: HostSpec): Readonly<Record<string, string>>;
  /** Web names are published publicly through this ingress: DNS records are written for them and a public probe applies. */
  readonly publishesNames: boolean;
  /** The stack must output a tunnel id for this ingress (else DNS has nothing to point at). */
  readonly requiresTunnelId: boolean;
  /**
   * RUNNER SIDE: what the converge must be handed to run this ingress, fetched
   * with the provider's own credential (the token is never a stack output).
   */
  convergeSecret(
    spec: HostSpec,
    target: { tunnelId?: string | undefined },
    get: (ref: string) => string | undefined,
    fetch: FetchLike,
  ): Promise<string | undefined>;
  /** What the host's public names point at, given what the stack produced (undefined: nothing to point at). */
  dnsTarget(
    tunnelId: string | undefined,
    serverIp: string | undefined,
  ): DnsTarget | undefined;
  /**
   * How routers attach to this ingress: the entry points they name, whether
   * they carry TLS, and whether `X-Forwarded-*` may be trusted (only behind a
   * proxy the host itself runs behind: a tunnel, never the open internet).
   */
  routers(spec: HostSpec): RouterSettings;
  /** The Traefik static config and compose for this ingress, and a script to run before it starts. */
  traefik(
    spec: HostSpec,
    files: Pick<
      HostFiles,
      | "traefikYml"
      | "traefikCompose"
      | "traefikDirectYml"
      | "traefikDirectCompose"
    >,
  ): { yml: string; compose: string; prepare?: string };
  /** Refuse a converge whose delivered secret does not fit the spec's ingress. */
  checkConverge(spec: HostSpec, delivered: string | undefined): void;
  /** The converge section that starts the ingress on the host, or undefined when nothing runs. */
  convergeScript(
    spec: HostSpec,
    delivered: string | undefined,
  ): string | undefined;
  /** The containers `convergeScript` starts by hand on a server, outside any compose project: `host down` of a server that stays removes them. */
  readonly startsContainers: readonly string[];
  /**
   * What this host does about the tunnel a gateway cluster shares (`gateway.cluster`): `none` for a
   * host with no cluster and for every ingress that has no tunnel to share, `owner` for the host that
   * creates it, `replica` for a host that only runs a client of it.
   */
  gatewayTunnelRole(spec: HostSpec): GatewayTunnelRole;
  /** The shared tunnel, declared by its owner (undefined for every other role). */
  declareGatewayTunnel(
    ctx: ProviderContext,
  ): { tunnelId: pulumi.Output<string> } | undefined;
  /**
   * RUNNER SIDE: what a host that runs a client of the shared tunnel needs of it: the client's token
   * and the name the gateway's DNS record has to point at. The tunnel is found by the gateway's name;
   * one that does not exist yet is a refusal naming what to run first. Absent for a host with no role.
   */
  gatewayConvergeSecret(
    spec: HostSpec,
    get: (ref: string) => string | undefined,
    fetch: FetchLike,
  ): Promise<{ token: string; dnsTarget: DnsTarget } | undefined>;
  /** Refuse a converge whose delivered gateway-tunnel token does not fit the host's role. */
  checkGatewayConverge(spec: HostSpec, delivered: string | undefined): void;
  /** The converge section that starts the client of the shared tunnel, or undefined for a host with none. */
  gatewayConvergeScript(
    spec: HostSpec,
    delivered: string | undefined,
  ): string | undefined;
}

interface RouterSettings {
  entryPoints: string[];
  tls?: { certResolver: string };
  trustForwardedHeaders: boolean;
  /**
   * The platform in front sets the visitor's address header (`cf-connecting-ip`) itself. False: nothing in front
   * does, so a caller could write that header, and the gateway's router deletes it.
   */
  platformAddress: boolean;
}

const PLAIN_ROUTERS: RouterSettings = {
  entryPoints: ["web"],
  trustForwardedHeaders: true,
  platformAddress: false,
};

/** Behind the Cloudflare tunnel the platform sets the visitor's address header and no one else can reach the host. */
const TUNNEL_ROUTERS: RouterSettings = {
  ...PLAIN_ROUTERS,
  platformAddress: true,
};

/** The certificate resolver name `packages/orchestrator/host/traefik.direct.yml` declares. */
const ACME_RESOLVER = "le";

/** cloudflared's connections to Cloudflare's edge (port 7844, TCP and UDP); `CLOUDFLARED_ARGS` names no region, so these two. */
const TUNNEL_EDGE: Readonly<Record<string, string>> = {
  "region1.v2.argotunnel.com":
    "cloudflared's connections to the tunnel edge (port 7844, TCP and UDP)",
  "region2.v2.argotunnel.com":
    "cloudflared's connections to the tunnel edge (port 7844, TCP and UDP)",
};

/** Let's Encrypt's production directory: the authority Traefik and Caddy ask when `ingress.tls.caServer` names none. */
const LETS_ENCRYPT = "acme-v02.api.letsencrypt.org";

/** ZeroSSL's ACME directory: Caddy's second default authority, asked when the first fails. */
const ZEROSSL = "acme.zerossl.com";

/** The ACME authority a host asks for its certificates: the one `ingress.tls.caServer` names, else the defaults given. */
function acmeAuthorities(
  spec: HostSpec,
  defaults: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const ca = spec.ingress.tls?.caServer;
  return ca
    ? {
        [new URL(ca).hostname]:
          "the ACME authority `ingress.tls.caServer` names (certificates)",
      }
    : defaults;
}

const cloudflareTunnel: IngressProvider = {
  id: "cloudflare-tunnel",
  images: [CLOUDFLARED_IMAGE_PINNED],
  reaches: () => TUNNEL_EDGE,
  declare: (ctx) => declareTunnel(ctx),
  preflightSecrets: (spec) => [
    {
      ref: spec.ingress.tokenFrom,
      why: "creates the tunnel; without it no container is reachable",
    },
  ],
  programEnv: (spec, get) =>
    spec.ingress.tokenFrom
      ? { CLOUDFLARE_API_TOKEN: get(spec.ingress.tokenFrom) }
      : {},
  providerKeys: () => ["cloudflare", "random"],
  startsContainers: [CLOUDFLARED_CONTAINER],
  publishesNames: true,
  requiresTunnelId: true,
  convergeSecret: async (spec, target, get, fetch) =>
    fetchTunnelToken({
      accountId: spec.ingress.accountId!,
      tunnelId: target.tunnelId!,
      apiToken: get(spec.ingress.tokenFrom!)!,
      fetch,
    }),
  dnsTarget: (tunnelId) =>
    tunnelId
      ? { type: "CNAME", content: tunnelCnameTarget(tunnelId), proxied: true }
      : undefined,
  routers: () => TUNNEL_ROUTERS,
  // The tunnel's connector runs on the host network and dials localhost:80, and
  // every pod reaches Traefik on the shared docker network, so the published
  // port is the loopback's alone: a bare "80:80" would answer on every address
  // of the host. (`none` keeps the file's own line: its owner fronts the host.)
  traefik: (spec, files) => ({
    yml: files.traefikYml,
    compose: loopbackOnly(spec, files.traefikCompose),
  }),
  checkConverge: (spec, delivered) => {
    if (!delivered)
      // cloudflared is the SOLE ingress (the firewall opens no 80/443), so a
      // converge without the token would leave a host that receives no traffic
      // and looks exactly like "the app is down".
      throw new Error(
        `host ${spec.id}: ingress is cloudflare-tunnel but no tunnel token was provided to converge`,
      );
  },
  convergeScript: (spec, delivered) =>
    cloudflaredConverge(delivered!, hostUserns(spec)),
  gatewayTunnelRole: (spec) => gatewayTunnelRole(spec),
  declareGatewayTunnel: (ctx) =>
    gatewayTunnelRole(ctx.spec) === "owner"
      ? declareGatewayTunnel(ctx)
      : undefined,
  gatewayConvergeSecret: async (spec, get, fetch) => {
    if (gatewayTunnelRole(spec) === "none") return undefined;
    const accountId = spec.ingress.accountId!;
    const apiToken = get(spec.ingress.tokenFrom!)!;
    const name = gatewayTunnelName(spec.gateway!.host);
    const tunnelId = await findTunnelByName({
      accountId,
      name,
      apiToken,
      fetch,
    });
    if (!tunnelId) throw new Error(gatewayTunnelMissing(spec, name, accountId));
    return {
      token: await fetchTunnelToken({ accountId, tunnelId, apiToken, fetch }),
      dnsTarget: {
        type: "CNAME",
        content: tunnelCnameTarget(tunnelId),
        proxied: true,
      },
    };
  },
  checkGatewayConverge: (spec, delivered) => {
    const role = gatewayTunnelRole(spec);
    if (role !== "none" && !delivered)
      throw new Error(
        `host ${spec.id}: this host serves the gateway ${spec.gateway!.host} as a node of a cluster, and no token of the gateway's tunnel was provided to converge`,
      );
    if (role === "none" && delivered)
      throw new Error(
        `host ${spec.id}: this host has no gateway cluster but a token of a gateway tunnel was provided`,
      );
  },
  gatewayConvergeScript: (spec, delivered) =>
    gatewayTunnelRole(spec) === "none"
      ? undefined
      : cloudflaredConverge(delivered!, hostUserns(spec), GATEWAY_CONNECTOR),
};

/**
 * The refusal of a host that runs a client of a gateway's tunnel before that tunnel exists: it says
 * which host creates it and what to run there first.
 */
function gatewayTunnelMissing(
  spec: HostSpec,
  name: string,
  accountId: string,
): string {
  const owner = spec.gateway?.cluster?.tunnelOwner;
  return owner && owner !== spec.id
    ? `host ${spec.id}: the tunnel of the gateway ${spec.gateway!.host} (${name}) does not exist in Cloudflare account ${accountId}. Its owner is ${owner}: run \`hq host up --host ${owner}\` first, then \`hq host up --host ${spec.id}\`.`
    : `host ${spec.id}: the tunnel of the gateway ${spec.gateway!.host} (${name}) was not found in Cloudflare account ${accountId} after the host was applied: run \`hq host up --host ${spec.id}\` again.`;
}

/** The plain Traefik compose with its one published port bound to the loopback. */
function loopbackOnly(spec: HostSpec, compose: string): string {
  const plain = '- "80:80"';
  if (!compose.includes(plain))
    throw new Error(
      `host ${spec.id}: the Traefik compose file has no \`${plain}\` line to bind to the loopback`,
    );
  return compose.replace(plain, '- "127.0.0.1:80:80"');
}

/** An ingress with no tunnel to share: a host on it has no gateway-tunnel role. */
const NO_GATEWAY_TUNNEL: Pick<
  IngressProvider,
  | "startsContainers"
  | "gatewayTunnelRole"
  | "declareGatewayTunnel"
  | "gatewayConvergeSecret"
  | "checkGatewayConverge"
  | "gatewayConvergeScript"
> = {
  startsContainers: [],
  gatewayTunnelRole: () => "none",
  declareGatewayTunnel: () => undefined,
  gatewayConvergeSecret: async () => undefined,
  checkGatewayConverge: () => {},
  gatewayConvergeScript: () => undefined,
};

const none: IngressProvider = {
  ...NO_GATEWAY_TUNNEL,
  id: "none",
  images: [],
  reaches: () => ({}),
  declare: () => undefined,
  preflightSecrets: () => [],
  programEnv: () => ({}),
  providerKeys: () => [],
  publishesNames: false,
  requiresTunnelId: false,
  convergeSecret: async () => undefined,
  dnsTarget: () => undefined,
  routers: () => PLAIN_ROUTERS,
  traefik: (_spec, files) => ({
    yml: files.traefikYml,
    compose: files.traefikCompose,
  }),
  checkConverge: (spec, delivered) => {
    if (delivered)
      throw new Error(
        `host ${spec.id}: ingress is none but a tunnel token was provided`,
      );
  },
  convergeScript: () => undefined,
};

/**
 * `ingress.provider: direct` — the host terminates TLS itself: Traefik on
 * :80/:443 with certificates from an ACME authority (HTTP challenge, one per
 * hostname, kept in a host directory). No cloud account, no tunnel. The public
 * ports are the owner's explicit line (`machine.firewall.web`, or their own
 * firewall), and because the host is on the open internet its forwardAuth does
 * not trust `X-Forwarded-*`. The names point at the host's address (an
 * unproxied A record).
 */
const direct: IngressProvider = {
  ...NO_GATEWAY_TUNNEL,
  id: "direct",
  images: [],
  reaches: (spec) =>
    acmeAuthorities(spec, {
      [LETS_ENCRYPT]: "Traefik's ACME authority (certificates)",
    }),
  declare: () => undefined,
  preflightSecrets: () => [],
  programEnv: () => ({}),
  providerKeys: () => [],
  publishesNames: true,
  requiresTunnelId: false,
  convergeSecret: async () => undefined,
  dnsTarget: (_tunnelId, serverIp) =>
    serverIp ? { type: "A", content: serverIp, proxied: false } : undefined,
  routers: () => ({
    entryPoints: ["websecure"],
    tls: { certResolver: ACME_RESOLVER },
    trustForwardedHeaders: false,
    platformAddress: false,
  }),
  traefik: (spec, files) => {
    const tls = spec.ingress.tls!;
    const ca = tls.caServer
      ? `caServer: ${JSON.stringify(tls.caServer)}`
      : "# caServer: the authority's production directory (the default)";
    return {
      yml: files.traefikDirectYml
        .replace("ACME_EMAIL", tls.email.replace(/["\\]/g, ""))
        .replace("# @@CA_SERVER@@", ca),
      compose: files.traefikDirectCompose,
      // Traefik refuses an acme.json that is not 0600.
      prepare: `mkdir -p "$DIR/acme"
[ -f "$DIR/acme/acme.json" ] || { umask 077; : > "$DIR/acme/acme.json"; }
chmod 600 "$DIR/acme/acme.json"
`,
    };
  },
  checkConverge: (spec, delivered) => {
    if (delivered)
      throw new Error(
        `host ${spec.id}: ingress is direct but a tunnel token was provided`,
      );
  },
  convergeScript: () => undefined,
};

/**
 * `ingress.provider: caddy-direct` — the host terminates TLS itself with Caddy
 * in front of Traefik (providers/ingress/caddy.ts). The public ports are the
 * owner's explicit line, as for `direct`, and the names point at the host's
 * address (an unproxied A record). Behind Caddy the routers are the tunnel's:
 * the plain `web` entry point, forwarded headers trusted, because Traefik is not
 * published and Caddy overwrites what a client sent.
 */
const caddyDirect: IngressProvider = {
  ...NO_GATEWAY_TUNNEL,
  id: "caddy-direct",
  startsContainers: [CADDY_CONTAINER],
  images: [CADDY_IMAGE_PINNED],
  reaches: (spec) =>
    acmeAuthorities(spec, {
      [LETS_ENCRYPT]: "Caddy's ACME authority (certificates)",
      [ZEROSSL]: "Caddy's second ACME authority, asked when the first fails",
    }),
  declare: () => undefined,
  preflightSecrets: () => [],
  programEnv: () => ({}),
  providerKeys: () => [],
  publishesNames: true,
  requiresTunnelId: false,
  convergeSecret: async () => undefined,
  dnsTarget: direct.dnsTarget,
  routers: () => PLAIN_ROUTERS,
  traefik: (spec, files) => ({
    yml: traefikBehindCaddy(spec, files.traefikYml),
    compose: traefikUnpublished(spec, files.traefikCompose),
  }),
  checkConverge: (spec, delivered) => {
    if (delivered)
      throw new Error(
        `host ${spec.id}: ingress is caddy-direct but a tunnel token was provided`,
      );
  },
  convergeScript: (spec) => caddyConverge(spec),
};

/**
 * `ingress.provider: tailnet` — the gateway and the app of a host that is this machine, on the owner's
 * tailnet over HTTPS, as one device of their own (providers/ingress/tailnet.ts). It publishes no name and
 * writes no record: the origins are the device's (`<host id>-gateway.<tailnet>`), Traefik stays on the
 * machine's loopback for the pods, and the delivered secret is the device's join key, present only when
 * the tailnet holds no such device yet.
 */
const tailnet: IngressProvider = {
  ...NO_GATEWAY_TUNNEL,
  id: "tailnet",
  images: [TAILSCALE_IMAGE_PINNED],
  reaches: () => TAILSCALE_REACHES,
  declare: () => undefined,
  preflightSecrets: (spec) => {
    const why =
      "mints the join key of the gateway's tailnet device (and lists the tailnet's devices)";
    return [
      { ref: spec.ingress.tailnet?.oauthFrom.clientId, why },
      { ref: spec.ingress.tailnet?.oauthFrom.clientSecret, why },
    ];
  },
  programEnv: () => ({}),
  providerKeys: () => [],
  publishesNames: false,
  requiresTunnelId: false,
  convergeSecret: (spec, _target, get, fetch) =>
    tailnetConvergeSecret(spec, get, fetch),
  dnsTarget: () => undefined,
  routers: () => PLAIN_ROUTERS,
  traefik: (_spec, files) => ({
    yml: files.traefikYml,
    compose: files.traefikCompose,
  }),
  // No key is a device that already exists; an empty one is never delivered.
  checkConverge: (spec, delivered) => {
    if (delivered === "")
      throw new Error(
        `host ${spec.id}: ingress is tailnet and the join key is empty`,
      );
  },
  convergeScript: (spec, delivered) => tailnetConverge(spec, delivered),
};

const PROVIDERS: Record<HostSpec["ingress"]["provider"], IngressProvider> = {
  "cloudflare-tunnel": cloudflareTunnel,
  direct,
  "caddy-direct": caddyDirect,
  tailnet,
  none,
};

export function ingressProvider(spec: HostSpec): IngressProvider {
  return PROVIDERS[spec.ingress.provider];
}
