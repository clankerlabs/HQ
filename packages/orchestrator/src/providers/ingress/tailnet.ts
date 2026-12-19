import type { HostSpec } from "../../schema/host.js";
import {
  GATEWAY_APP_PORT,
  GATEWAY_PORT,
  hostServesApp,
} from "../../schema/gateway-config.js";
import {
  TAILNET_APP_PORT,
  tailnetDeviceName,
  tailnetGatewayHost,
} from "../../schema/tailnet.js";
import {
  TAILNET_CONTAINER,
  TAILNET_FLAGS,
  TAILNET_STATE_VOLUME,
  TAILSCALE_IMAGE_PINNED,
} from "../../host/layout.js";
import { shellQuote } from "../../host/shell.js";
import { readTailnetDevices, mintTaggedAuthKey } from "../access/tailscale.js";
import type { FetchLike } from "./cloudflare-tunnel.js";

/**
 * `ingress.provider: tailnet` — the gateway and the app of a host that is THIS MACHINE, on the owner's
 * tailnet, over HTTPS, as one device of their own.
 *
 * The device is a Tailscale container beside the gateway (userspace networking: no tun device, no
 * capability, no published port), not the machine: nothing is installed on the machine and its own
 * Tailscale, if it has one, is never touched. Its tailnet name is `ingress.tailnet.device`, else the host's
 * id plus `-gateway` (`schema/tailnet.ts`), so every origin is known before the device exists; the container serves
 * `https://<name>` to the gateway and `https://<name>:8443` to the app (`tailscale serve`'s config
 * file, `TS_SERVE_CONFIG`), with a certificate Tailscale issues for that one name. Nothing is public:
 * no `funnel`, no published port, and a device answers only to the tailnet's own policy.
 *
 * RUNNER SIDE: the OAuth client mints a tagged, single-use key for the device, and only when the tailnet
 * has no device of that name yet (`tailnetConvergeSecret`); the key goes to a 0600 env file, never argv.
 * A device that exists keeps its node key in a Docker volume, so a routine converge restarts nothing.
 *
 * What the engine cannot do is switch HTTPS certificates on in the tailnet's settings (once, by hand):
 * the converge reads the device's own report after the join and says so.
 */

/** The `serve` config the device runs: the gateway on 443, and the app on its own port when the host serves it. */
export function tailnetServeConfig(spec: HostSpec): string {
  const web: Record<string, unknown> = {
    "${TS_CERT_DOMAIN}:443": {
      Handlers: { "/": { Proxy: `http://gateway:${GATEWAY_PORT}` } },
    },
  };
  const tcp: Record<string, unknown> = { "443": { HTTPS: true } };
  if (hostServesApp(spec)) {
    web[`\${TS_CERT_DOMAIN}:${TAILNET_APP_PORT}`] = {
      Handlers: { "/": { Proxy: `http://gateway:${GATEWAY_APP_PORT}` } },
    };
    tcp[String(TAILNET_APP_PORT)] = { HTTPS: true };
  }
  return `${JSON.stringify({ TCP: tcp, Web: web }, null, 2)}\n`;
}

/** The join key, or nothing when the tailnet already holds the device (it keeps its own node key). */
export async function tailnetConvergeSecret(
  spec: HostSpec,
  get: (ref: string) => string | undefined,
  fetch: FetchLike,
): Promise<string | undefined> {
  const t = spec.ingress.tailnet!;
  const clientId = get(t.oauthFrom.clientId);
  const clientSecret = get(t.oauthFrom.clientSecret);
  if (!clientId || !clientSecret)
    throw new Error(
      `host ${spec.id}: the Tailscale OAuth client (${t.oauthFrom.clientId}, ${t.oauthFrom.clientSecret}) is not resolved`,
    );
  const client = { fetch, clientId, clientSecret };
  const name = tailnetGatewayHost(spec)!;
  const devices = await readTailnetDevices(client);
  if (devices.some((d) => d.name.replace(/\.$/, "") === name)) return undefined;
  return mintTaggedAuthKey(
    client,
    t.tag,
    `orchestrator host ${spec.id} gateway device`,
  );
}

const MARK = "ORCHESTRATOR_TAILNET_EOF";

/**
 * The converge section: the device's `serve` file, its env file (the join key, when one was minted),
 * the container, and the check that the tailnet agrees with the spec.
 *
 *   - a key was minted: the tailnet holds no such device, so any state the volume has is stale and the
 *     device is created again from nothing;
 *   - no key: the device exists, so this machine must hold its state; without it the join cannot be
 *     repeated and the converge says which record to delete;
 *   - the container is recreated only when the image, the flags, the environment or the `serve` file
 *     changed (a label holds their hash), so a routine converge restarts nothing.
 */
/**
 * The converge section of a host whose spec has no tailnet ingress: the device of an earlier spec (or of
 * `ingress.provider: tailnet` before it was changed or the `gateway:` block dropped) is removed, as the
 * gateway is when its block goes: a device the spec no longer declares must not stay on the tailnet. Its
 * STATE VOLUME stays (the node key; `docker volume rm ${TAILNET_STATE_VOLUME}` forgets it) and so does
 * the tailnet's record of the device, which only the admin console can delete.
 */
export function tailnetRemoval(): string {
  return `
# ── tailnet: none declared — make sure no device of this host stays on the tailnet ──
# A spec without \`ingress.provider: tailnet\` runs no tailnet device. Its state volume stays; the
# device's record in the tailnet's admin console (Machines) is deleted there, by hand.
if docker inspect ${TAILNET_CONTAINER} >/dev/null 2>&1; then
  docker rm -f ${TAILNET_CONTAINER} >/dev/null
  echo "${TAILNET_CONTAINER}: removed (the spec declares no tailnet device); its state volume ${TAILNET_STATE_VOLUME} is kept"
fi
`;
}

export function tailnetConverge(
  spec: HostSpec,
  authKey: string | undefined,
): string {
  const device = tailnetDeviceName(spec);
  const fqdn = tailnetGatewayHost(spec)!;
  const serve = tailnetServeConfig(spec);
  if (serve.includes(MARK))
    throw new Error(`host ${spec.id}: the tailnet serve file contains ${MARK}`);
  const env = [
    `TS_HOSTNAME=${device}`,
    "TS_STATE_DIR=/var/lib/tailscale",
    "TS_SOCKET=/tmp/tailscaled.sock",
    "TS_SERVE_CONFIG=/config/serve.json",
    "TS_USERSPACE=true",
    "TS_AUTH_ONCE=true",
  ];
  const hello = `tailnet: ${fqdn}`;
  return `
# ── tailnet: the gateway and the app on your tailnet (ingress.provider: tailnet) ──
# One device of its own, named ${device}: a Tailscale container beside the gateway, in userspace
# (no tun device, no capability, no published port). Nothing is installed on this machine and its own
# Tailscale is not touched. The join key, when there is one, is in a 0600 env file, never on a command line.
mkdir -p "$DIR/tailnet"
cat > "$DIR/tailnet/serve.json" <<'${MARK}'
${serve.replace(/\n$/, "")}
${MARK}
umask 077
${authKey !== undefined ? `printf 'TS_AUTHKEY=%s\\n' ${shellQuote(authKey)} > "$DIR/tailnet/auth.env"` : `: > "$DIR/tailnet/auth.env"`}
umask 022
WANT_IMAGE=${shellQuote(TAILSCALE_IMAGE_PINNED)}
TAILNET_FLAGS=${shellQuote(TAILNET_FLAGS)}
TAILNET_ENV=${shellQuote(env.join(" "))}
WANT_SHA=$( { cat "$DIR/tailnet/serve.json"; printf '%s\\n%s\\n%s\\n' "$WANT_IMAGE" "$TAILNET_FLAGS" "$TAILNET_ENV"; } | sha256sum | cut -d' ' -f1)
HAVE_SHA=$(docker inspect ${TAILNET_CONTAINER} --format '{{ index .Config.Labels "net.clanker.factory/tailnet-sha256" }}' 2>/dev/null || true)
HAVE_RUNNING=$(docker inspect ${TAILNET_CONTAINER} --format '{{ .State.Running }}' 2>/dev/null || true)
${
  authKey !== undefined
    ? `# The tailnet has no device of this name, so what the volume holds is stale: join again from nothing.
docker rm -f ${TAILNET_CONTAINER} >/dev/null 2>&1 || true
docker volume rm -f ${TAILNET_STATE_VOLUME} >/dev/null 2>&1 || true
HAVE_RUNNING=false`
    : `if ! docker volume inspect ${TAILNET_STATE_VOLUME} >/dev/null 2>&1; then
  echo "::error::the tailnet already holds a device named ${device}, and this machine has no state for it (volume ${TAILNET_STATE_VOLUME}), so it cannot join as that device again — delete ${fqdn} in the tailnet's admin console (Machines), then run the converge again" >&2
  exit 1
fi`
}
if [ "$HAVE_SHA" = "$WANT_SHA" ] && [ "$HAVE_RUNNING" = "true" ]; then
  echo "${TAILNET_CONTAINER}: up to date"
else
  docker rm -f ${TAILNET_CONTAINER} >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  docker run -d --name ${TAILNET_CONTAINER} --restart unless-stopped --network traefik-public \\
    -v ${TAILNET_STATE_VOLUME}:/var/lib/tailscale \\
    -v "$DIR/tailnet/serve.json:/config/serve.json:ro" \\
    --env-file "$DIR/tailnet/auth.env" \\
${env.map((e) => `    -e ${e} \\`).join("\n")}
    --label "net.clanker.factory/tailnet-sha256=$WANT_SHA" \\
    $TAILNET_FLAGS \\
    "$WANT_IMAGE"
  echo "${TAILNET_CONTAINER}: started ($WANT_IMAGE)"
fi
# The device's own report, once it has joined: it is running, it has the name the spec says, and the
# tailnet issues certificates (HTTPS certificates are switched on once, in the tailnet's settings).
TS_JSON=
for _ in $(seq 1 30); do
  TS_JSON=$(docker exec ${TAILNET_CONTAINER} tailscale --socket=/tmp/tailscaled.sock status --json --peers=false 2>/dev/null | tr -d ' \\t\\r\\n' || true)
  case "$TS_JSON" in
    *'"BackendState":"Running"'*) break ;;
  esac
  sleep 2
done
case "$TS_JSON" in
  *'"BackendState":"Running"'*) ;;
  *)
    echo "::error::${TAILNET_CONTAINER} did not join the tailnet in 60 seconds. If this machine has no state for ${device} and the tailnet holds one, delete ${fqdn} in the admin console; otherwise its log follows" >&2
    docker logs --tail 40 ${TAILNET_CONTAINER} 2>&1 | sed 's/tskey-[A-Za-z0-9-]*/tskey-***/g' >&2 || true
    exit 1
    ;;
esac
case "$TS_JSON" in
  *'"DNSName":"${fqdn}."'*) ;;
  *)
    TS_NAME=$(printf '%s' "$TS_JSON" | sed -n 's/.*"DNSName":"\\([^"]*\\)".*/\\1/p')
    echo "::error::${TAILNET_CONTAINER} joined as \${TS_NAME:-an unknown name}, and the spec says ${fqdn}: ingress.tailnet.domain must be the tailnet's DNS name (the admin console's DNS page shows it), and a device already named ${device} must be deleted there first" >&2
    exit 1
    ;;
esac
TS_CERTS=$(printf '%s' "$TS_JSON" | sed -n 's/.*"CertDomains":\\[\\([^]]*\\)\\].*/\\1/p')
case "$TS_CERTS" in
  *'"${fqdn}"'*) ;;
  *)
    echo "::error::the tailnet issues no certificate for ${fqdn}: switch HTTPS certificates on once in the tailnet's settings (admin console, DNS, HTTPS Certificates), then run the converge again" >&2
    exit 1
    ;;
esac
echo "${hello} (HTTPS: the gateway on 443${hostServesApp(spec) ? `, the app on ${TAILNET_APP_PORT}` : ""})"
`;
}
