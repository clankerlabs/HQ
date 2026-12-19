import { LOOPBACK_ZONE } from "./refs.js";

/**
 * Where a name on a host answers, as a browser or the engine writes it. The
 * one rule for every origin the engine renders or prints (the gateway's, the
 * app's, a pod's): `https://<name>`, because every name a host publishes is
 * served behind TLS. A name under the `localhost` zone is the exception: it is
 * the loopback of the machine the host is (`transport.provider: local`), where
 * Traefik answers plain HTTP on `127.0.0.1:<transport.local.port>`, so it is
 * `http://<name>`, with the port when it is not 80. Browsers treat such an
 * origin as secure, so the gateway's `__Host-` cookies still work there.
 */
export function webOrigin(
  spec: { transport: { local?: { port?: number | undefined } | undefined } },
  hostname: string,
): string {
  if (!isLoopbackName(hostname)) return `https://${hostname}`;
  const port = spec.transport.local?.port ?? 80;
  return port === 80 ? `http://${hostname}` : `http://${hostname}:${port}`;
}

/** Is this a name under the `localhost` zone (the loopback of whoever resolves it, RFC 6761)? */
export function isLoopbackName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === LOOPBACK_ZONE || h.endsWith(`.${LOOPBACK_ZONE}`);
}
