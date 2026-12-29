import type { HostSpec } from "../../schema/host.js";
import { shellQuote } from "../../host/shell.js";
import {
  CADDY_CONTAINER,
  CADDY_FLAGS,
  CADDY_IMAGE_PINNED,
  hostUserns,
} from "../../host/layout.js";
import { TRAEFIK_CONTAINER } from "../../container/front-network.js";

/**
 * `ingress.provider: caddy-direct` — the host terminates TLS itself, with Caddy
 * in FRONT of Traefik. Caddy owns TCP/80 and TCP/443 (published by Docker, as
 * `direct` publishes Traefik's), obtains and renews a certificate for each
 * hostname on first use, and proxies the plain request to Traefik over the
 * `traefik-public` network, where Traefik is no longer published at all. Every
 * route file, the pod gate and the container verbs are exactly the tunnel's:
 * routers on the plain `web` entry point, no TLS of their own. That is why this
 * is a proxy in front rather than a replacement: Traefik carries the routes and
 * the forward-auth middleware, and Caddy is the part that changed.
 *
 * Certificates are issued ON DEMAND, because a pod's hostnames appear when a
 * container verb writes a route file, not when the host converges. Caddy asks a
 * loopback-only answerer inside its own container before it issues (`ask`), and
 * the answerer says yes to the host's own zones (`dns.zones`) and no to
 * anything else, so a request for `anything.example.org` cannot make the host
 * ask an authority for a certificate. Within a zone it is looser than `direct`,
 * where Traefik asks only for a name with a router: with a wildcard record in
 * the zone, anyone can make the host request a certificate for a name nobody
 * uses (`dns.provider: route53` is therefore refused with this ingress).
 *
 * Traefik trusts the forwarded headers on its plain entry point (`insecure`),
 * which it can do because nothing outside the host reaches that entry point:
 * Caddy overwrites whatever a client sent and the port is not published.
 */

/** Where the `ask` answerer listens: inside Caddy's own container. */
const ASK_ADDRESS = "127.0.0.1:9123";
const DELIMITER = "CADDYFILE_EOF";

/** The Caddyfile for a host spec: global options, the `ask` answerer, the TLS site, the redirect. */
export function renderCaddyfile(spec: HostSpec): string {
  const tls = spec.ingress.tls;
  if (!tls)
    throw new Error(
      `host ${spec.id}: ingress is caddy-direct but \`ingress.tls\` is missing`,
    );
  // A regular expression, because Caddy's `query` matcher reads `*.<zone>` as those very characters.
  const zones = spec.dns.zones.map((z) => z.replaceAll(".", "\\.")).join("|");
  const ca = tls.caServer
    ? `acme_ca ${JSON.stringify(tls.caServer)}`
    : "# acme_ca: the authority's production directory (the default)";
  return `# The edge proxy of this host (\`ingress.provider: caddy-direct\`), written by
# \`orchestrator host converge\`. Edit the host spec, not this file.
{
	# No management API: the one thing that could reconfigure it live.
	admin off
	email ${JSON.stringify(tls.email)}
	${ca}
	servers {
		# Only TCP is published.
		protocols h1 h2
	}
	on_demand_tls {
		ask http://${ASK_ADDRESS}/ask
	}
}

# Does this host want a certificate for this name? Loopback inside the container.
http://${ASK_ADDRESS} {
	bind 127.0.0.1
	@known vars_regexp {query.domain} (?i)^([a-z0-9_-]+\\.)*(${zones})$
	respond @known 200
	respond 403
}

# Every name of the host's zones, TLS on first use, then Traefik.
https:// {
	tls {
		on_demand
	}
	reverse_proxy ${TRAEFIK_CONTAINER}:80 {
		# Long-lived streams are never held back.
		flush_interval -1
	}
}

# The ACME challenge is answered before this; everything else moves to TLS.
http:// {
	redir https://{host}{uri} permanent
}
`;
}

/** The plain Traefik static config, trusting the forwarded headers Caddy sets (nothing else reaches the entry point). */
export function traefikBehindCaddy(spec: HostSpec, yml: string): string {
  const entry = '    address: ":80"\n';
  if (!yml.includes(entry))
    throw new Error(
      `host ${spec.id}: traefik.yml has no \`address: ":80"\` line to add the forwarded-header trust to`,
    );
  return yml.replace(
    entry,
    `${entry}    forwardedHeaders:\n      # Reached only through Caddy (ingress.provider: caddy-direct): it replaces\n      # whatever a client sent, and this port is not published.\n      insecure: true\n`,
  );
}

/** The plain Traefik compose without its published port: Caddy publishes 80 and 443, Traefik is reached on the network. */
export function traefikUnpublished(spec: HostSpec, compose: string): string {
  const ports = '    ports:\n      - "80:80"\n';
  if (!compose.includes(ports))
    throw new Error(
      `host ${spec.id}: the Traefik compose file has no \`ports\` section of \`- "80:80"\` to remove`,
    );
  return compose.replace(ports, "");
}

/**
 * The converge section that runs Caddy beside Traefik: the Caddyfile and the
 * container's flags and image are the recreate decision (labels hold their
 * hashes), so a routine converge restarts nothing.
 */
export function caddyConverge(spec: HostSpec): string {
  const caddyfile = renderCaddyfile(spec);
  if (caddyfile.includes(DELIMITER))
    throw new Error(`host ${spec.id}: the Caddyfile contains ${DELIMITER}`);
  return `
# ── caddy: TLS in front of Traefik ────────────────────────────────────────────
# Certificates and the ACME account live in $DIR/caddy/data, a host directory, so a
# restart or a recreate keeps them. No secret is involved: the file holds the
# contact address and the host's zones. Recreated only when the file, the image or
# the flags change (labels hold their hashes).
mkdir -p "$DIR/caddy/data"
${
  hostUserns(spec) === "remap"
    ? `# The engine remaps user ids: Caddy's root is the first id of the remapped range on the host.
chown -R "$USERNS_BASE:$USERNS_BASE" "$DIR/caddy/data"
`
    : ""
}cat > "$DIR/caddy/Caddyfile" <<'${DELIMITER}'
${caddyfile.replace(/\n$/, "")}
${DELIMITER}
CADDY_SHA=$(sha256sum "$DIR/caddy/Caddyfile" | cut -d' ' -f1)
WANT_IMAGE=${shellQuote(CADDY_IMAGE_PINNED)}
CADDY_FLAGS=${shellQuote(CADDY_FLAGS)}
FLAGS_SHA=$(printf '%s' "$CADDY_FLAGS" | sha256sum | cut -d' ' -f1)
HAVE_IMAGE=$(docker inspect ${CADDY_CONTAINER} --format '{{ .Config.Image }}' 2>/dev/null || true)
HAVE_SHA=$(docker inspect ${CADDY_CONTAINER} --format '{{ index .Config.Labels "net.clanker.factory/caddyfile-sha256" }}' 2>/dev/null || true)
HAVE_FLAGS=$(docker inspect ${CADDY_CONTAINER} --format '{{ index .Config.Labels "net.clanker.factory/flags-sha256" }}' 2>/dev/null || true)
HAVE_RUNNING=$(docker inspect ${CADDY_CONTAINER} --format '{{ .State.Running }}' 2>/dev/null || true)
if [ "$HAVE_IMAGE" = "$WANT_IMAGE" ] && [ "$HAVE_SHA" = "$CADDY_SHA" ] && [ "$HAVE_FLAGS" = "$FLAGS_SHA" ] && [ "$HAVE_RUNNING" = "true" ]; then
  echo "caddy: up to date"
else
  docker rm -f ${CADDY_CONTAINER} >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  docker run -d --name ${CADDY_CONTAINER} --restart unless-stopped --network traefik-public \\
    -p 80:80 -p 443:443 \\
    -v "$DIR/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \\
    -v "$DIR/caddy/data:/data" \\
    --label "net.clanker.factory/caddyfile-sha256=$CADDY_SHA" \\
    --label "net.clanker.factory/flags-sha256=$FLAGS_SHA" \\
    $CADDY_FLAGS \\
    "$WANT_IMAGE"
  echo "caddy: started ($WANT_IMAGE)"
fi
`;
}
