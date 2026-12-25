import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import * as random from "@pulumi/random";
import type { ProviderContext } from "../context.js";
import { shellQuote } from "../../host/shell.js";
import {
  CLOUDFLARED_ARGS,
  CLOUDFLARED_FLAGS,
  CLOUDFLARED_GATEWAY_ARGS,
  CLOUDFLARED_CONTAINER,
  CLOUDFLARED_GATEWAY_CONTAINER,
  CLOUDFLARED_IMAGE_PINNED,
  gatewayTunnelName,
} from "../../host/layout.js";

/**
 * `ingress.provider: cloudflare-tunnel` — a named tunnel with REMOTE
 * config: one catch-all ingress to Traefik on :80. Cloudflare terminates
 * TLS at the edge (Universal SSL covers `<label>.<zone>`, which is why
 * `orchestrator validate` refuses ≥3-label hostnames without an advanced
 * certificate), so the host needs no 80/443 and no certificates.
 *
 * The TUNNEL SECRET is a
 * `random.RandomBytes` resource (32 bytes, base64 — the minimum the API
 * accepts): a resource so it is stable across `up`s, and never a seeded
 * value (nothing seeds one).
 * Replacing the tunnel changes its id and orphans every container
 * CNAME, which is why the secret must not drift between applies.
 *
 * The tunnel TOKEN (the JWT cloudflared runs with) is NOT a Pulumi output
 * (`no-secret-outputs.test.ts`); the runner fetches it from the API with the
 * ingress token (`fetchTunnelToken`) and delivers it to the host over the
 * SSH converge — never through cloud-init (metadata exposure).
 */
export interface TunnelIngress {
  tunnel: cloudflare.ZeroTrustTunnelCloudflared;
  tunnelId: pulumi.Output<string>;
}

/** The ingress rules, as a plain value so a test can assert them without unwrapping Outputs. */
const TUNNEL_INGRESS_CONFIG = {
  ingresses: [{ service: "http://localhost:80" }],
} as const;

export function declareTunnel(ctx: ProviderContext): TunnelIngress {
  const { names, cloud } = ctx;
  return declareNamedTunnel(ctx, {
    tunnel: names.tunnel,
    config: names.tunnelConfig,
    secret: names.tunnelSecret,
    name: cloud.tunnel,
  });
}

/**
 * The tunnel a gateway CLUSTER shares, declared by the host that owns it. It is a tunnel of its
 * own, never the host's: the host's tunnel carries the names of the containers on that host, and a
 * client of it on another host would receive requests for containers that are not there.
 */
export function declareGatewayTunnel(ctx: ProviderContext): TunnelIngress {
  const { spec, names } = ctx;
  return declareNamedTunnel(ctx, {
    tunnel: names.gatewayTunnel,
    config: names.gatewayTunnelConfig,
    secret: names.gatewayTunnelSecret,
    name: gatewayTunnelName(spec.gateway!.host),
  });
}

function declareNamedTunnel(
  ctx: ProviderContext,
  n: { tunnel: string; config: string; secret: string; name: string },
): TunnelIngress {
  const { spec } = ctx;
  if (spec.ingress.provider !== "cloudflare-tunnel" || !spec.ingress.accountId)
    throw new Error(
      "declareTunnel needs `ingress.provider: cloudflare-tunnel` with an accountId",
    );
  const accountId = spec.ingress.accountId;

  const secret = new random.RandomBytes(n.secret, { length: 32 });
  const tunnelSecret = pulumi.secret(secret.base64);

  const tunnel = new cloudflare.ZeroTrustTunnelCloudflared(n.tunnel, {
    accountId,
    name: n.name,
    tunnelSecret,
    configSrc: "cloudflare",
  });

  new cloudflare.ZeroTrustTunnelCloudflaredConfig(n.config, {
    accountId,
    tunnelId: tunnel.id,
    config: {
      ingresses: TUNNEL_INGRESS_CONFIG.ingresses.map((i) => ({ ...i })),
    },
  });

  return { tunnel, tunnelId: tunnel.id };
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** `manual`: a redirect is returned as its 3xx status, never followed (the org membership check). */
    redirect?: "manual" | "follow";
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
}>;

/**
 * RUNNER SIDE. `GET /accounts/{account}/cfd_tunnel/{id}/token` → the JWT.
 * The same value `cloudflare.getZeroTrustTunnelCloudflaredToken` would give
 * inside the program, fetched outside it so it is never an output.
 */
export async function fetchTunnelToken(args: {
  accountId: string;
  tunnelId: string;
  apiToken: string;
  fetch: FetchLike;
}): Promise<string> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(args.accountId)}/cfd_tunnel/${encodeURIComponent(args.tunnelId)}/token`;
  const res = await args.fetch(url, {
    headers: { Authorization: `Bearer ${args.apiToken}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Cloudflare tunnel token request failed: HTTP ${res.status}`,
    );
  let body: { success?: boolean; result?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("Cloudflare tunnel token response was not JSON");
  }
  if (!body.success || typeof body.result !== "string" || body.result === "")
    throw new Error("Cloudflare tunnel token response had no result");
  return body.result;
}

/**
 * RUNNER SIDE. The id of the active tunnel of that name in the account, or undefined when there is
 * none. A gateway cluster's tunnel is found by its name (`gatewayTunnelName`), so the host that
 * runs a client of it needs nothing from the host that created it but the name of the gateway.
 * More than one active tunnel of one name is refused: the client could be given the wrong one.
 */
export async function findTunnelByName(args: {
  accountId: string;
  name: string;
  apiToken: string;
  fetch: FetchLike;
}): Promise<string | undefined> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(args.accountId)}/cfd_tunnel?name=${encodeURIComponent(args.name)}&is_deleted=false`;
  const res = await args.fetch(url, {
    headers: { Authorization: `Bearer ${args.apiToken}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Cloudflare tunnel lookup for ${args.name} failed: HTTP ${res.status}`,
    );
  let body: { success?: boolean; result?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("Cloudflare tunnel lookup response was not JSON");
  }
  if (!body.success || !Array.isArray(body.result))
    throw new Error("Cloudflare tunnel lookup response had no result");
  const hits = (body.result as { id?: unknown; name?: unknown }[]).filter(
    (t) => t.name === args.name && typeof t.id === "string" && t.id !== "",
  );
  if (hits.length > 1)
    throw new Error(
      `Cloudflare account ${args.accountId} holds ${hits.length} active tunnels named ${args.name}: delete the extra ones in the Cloudflare dashboard so the name is one tunnel`,
    );
  return hits[0] ? (hits[0].id as string) : undefined;
}

/** The CNAME target every hostname on this host points at. */
export function tunnelCnameTarget(tunnelId: string): string {
  return `${tunnelId}.cfargotunnel.com`;
}

/** One tunnel client container on the host: its name (also its token file's), its argv and the title of its converge section. */
export interface Connector {
  container: string;
  args: string;
  title: string;
}

/** The host's own tunnel client, the sole ingress. */
const HOST_CONNECTOR: Connector = {
  container: CLOUDFLARED_CONTAINER,
  args: CLOUDFLARED_ARGS,
  title: "cloudflared: the sole ingress",
};

/** The client of the tunnel a gateway cluster shares, beside the host's own. */
export const GATEWAY_CONNECTOR: Connector = {
  container: CLOUDFLARED_GATEWAY_CONTAINER,
  args: CLOUDFLARED_GATEWAY_ARGS,
  title: "cloudflared-gateway: the tunnel the gateway's name points at",
};

/**
 * The converge section that runs cloudflared on the host (the sole ingress: the
 * firewall opens no 80/443). The token goes into a 0600 env file, never argv.
 */
export function cloudflaredConverge(
  tunnelToken: string,
  /** The host's engine remaps user ids (`security.userns: remap`): the tunnel client keeps the host's own ids. */
  userns: "remap" | "off" = "off",
  connector: Connector = HOST_CONNECTOR,
): string {
  const { container, args, title } = connector;
  const envFile = `${container}.env`;
  // `--network host` cannot be combined with a remapped container: the engine refuses it.
  // The tunnel client dials out and binds nothing the host's network does not already give it,
  // and it keeps every other restriction of its flags (no capability, read-only root, ceilings).
  const flags =
    userns === "remap"
      ? `${CLOUDFLARED_FLAGS} --userns host`
      : CLOUDFLARED_FLAGS;
  return `
# ── ${title} ─────────────────────────────────────────────
# Token in a 0600 env file, never on the command line (the legacy \`--token\`
# argument was readable by every process on the box). Recreated only when the
# token or the image changes: the sha256 label is compared, so a routine
# converge does not restart the tunnel.
umask 077
printf 'TUNNEL_TOKEN=%s\\n' ${shellQuote(tunnelToken)} > "$DIR/${envFile}"
umask 022
TOKEN_SHA=$(sha256sum "$DIR/${envFile}" | cut -d' ' -f1)
WANT_IMAGE=${shellQuote(CLOUDFLARED_IMAGE_PINNED)}
HAVE_IMAGE=$(docker inspect ${container} --format '{{ .Config.Image }}' 2>/dev/null || true)
HAVE_SHA=$(docker inspect ${container} --format '{{ index .Config.Labels "net.clanker.factory/token-sha256" }}' 2>/dev/null || true)
HAVE_RUNNING=$(docker inspect ${container} --format '{{ .State.Running }}' 2>/dev/null || true)
# The container's own flags (no capability, nothing gained through a setuid
# program, a read-only root, ceilings) are part of the recreate decision too,
# through a label that holds their hash, so a host that started before them
# takes them on its next converge.
CLOUDFLARED_FLAGS=${shellQuote(flags)}
FLAGS_SHA=$(printf '%s' "$CLOUDFLARED_FLAGS" | sha256sum | cut -d' ' -f1)
HAVE_FLAGS=$(docker inspect ${container} --format '{{ index .Config.Labels "net.clanker.factory/flags-sha256" }}' 2>/dev/null || true)
# The metrics listener stays on loopback: on the host network cloudflared's
# default binds every interface, and while the cloud firewall hides it from
# the internet, a tailnet peer would still see it. The argv is part of the
# recreate decision so this line reaches a host that started before it.
CLOUDFLARED_ARGS=${shellQuote(args)}
# .Config.Cmd is what this line passed after the image; .Args would carry
# the image's own entrypoint flags in front of it and never match.
HAVE_ARGS=$(docker inspect ${container} --format '{{ join .Config.Cmd " " }}' 2>/dev/null || true)
if [ "$HAVE_IMAGE" = "$WANT_IMAGE" ] && [ "$HAVE_SHA" = "$TOKEN_SHA" ] && [ "$HAVE_ARGS" = "$CLOUDFLARED_ARGS" ] && [ "$HAVE_FLAGS" = "$FLAGS_SHA" ] && [ "$HAVE_RUNNING" = "true" ]; then
  echo "${container}: up to date"
else
  docker rm -f ${container} >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  docker run -d --name ${container} --restart unless-stopped --network host \\
    --env-file "$DIR/${envFile}" \\
    --label "net.clanker.factory/token-sha256=$TOKEN_SHA" \\
    --label "net.clanker.factory/flags-sha256=$FLAGS_SHA" \\
    $CLOUDFLARED_FLAGS \\
    "$WANT_IMAGE" $CLOUDFLARED_ARGS
  echo "${container}: started ($WANT_IMAGE)"
fi
`;
}

/** A tunnel's secret is write-only: the cloud never returns it, so it is never diffed (`providers/ignored-inputs.ts`). */
export const TUNNEL_IGNORED_INPUTS: Readonly<Record<string, string[]>> = {
  "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared": [
    "tunnelSecret",
  ],
};
