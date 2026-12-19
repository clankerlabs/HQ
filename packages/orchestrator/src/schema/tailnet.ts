/**
 * The names of `ingress.provider: tailnet`: a host that is this machine and is reached by other people
 * through ONE device of its own on the owner's tailnet (docs/hosts.md, "A tailnet in front of this machine").
 *
 * The device is a sidecar of the gateway, not the machine: nothing is installed on the machine and its own
 * Tailscale, if it has one, is never touched. The tailnet gives that device one name and a certificate for
 * that name alone, so the gateway and the app are two HTTPS ports of one name: the gateway on 443 (what
 * `hq login --server` takes) and the app on `TAILNET_APP_PORT`. Everything is derived from the host's `id`
 * and the tailnet's name, so the origins are known before the device exists and the sidecar checks, once
 * it has joined, that the tailnet agrees.
 *
 * Pure: the schema, the gateway's settings and the ingress provider all read these, and none reads the other.
 */

/** The device's name is the host's id plus this suffix: it never matches the host's own device (`<id>`, or `<id>-<n>`). */
export const TAILNET_DEVICE_SUFFIX = "-gateway";

/** The HTTPS port the web app answers on, beside the gateway's 443. */
export const TAILNET_APP_PORT = 8443;

/** A tailnet's own DNS name: `tail1234.ts.net`. */
export const TAILNET_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*\.ts\.net$/;

/** A device's name on the tailnet: one DNS label (what `ingress.tailnet.device` takes). */
export const TAILNET_DEVICE_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The device's name on the tailnet, with no domain: `ingress.tailnet.device` when the spec names it,
 * else `<host id>-gateway`. The name is the gateway's origin (`<name>.<tailnet>`), so it is known before
 * the device exists.
 */
export function tailnetDeviceName(spec: {
  id: string;
  ingress?: { tailnet?: { device?: string | undefined } | undefined };
}): string {
  return spec.ingress?.tailnet?.device ?? `${spec.id}${TAILNET_DEVICE_SUFFIX}`;
}

/** The device's full name, and so the gateway's `gateway.host`: `<host id>-gateway.<tailnet>`. */
export function tailnetGatewayHost(spec: {
  id: string;
  ingress: {
    tailnet?: { domain: string; device?: string | undefined } | undefined;
  };
}): string | undefined {
  const t = spec.ingress.tailnet;
  return t ? `${tailnetDeviceName(spec)}.${t.domain}` : undefined;
}

/** The app's origin on the tailnet: the gateway's name on `TAILNET_APP_PORT`. */
export function tailnetAppOrigin(gatewayHost: string): string {
  return `https://${gatewayHost}:${TAILNET_APP_PORT}`;
}

/** Does this host put its gateway and its app on the tailnet (`ingress.provider: tailnet`)? */
export function servesOnTailnet(spec: {
  ingress: { provider: string };
}): boolean {
  return spec.ingress.provider === "tailnet";
}
