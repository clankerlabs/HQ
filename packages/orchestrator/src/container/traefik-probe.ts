import { shellQuote } from "../host/converge.ts";
import { machineProvider } from "../providers/machine/index.ts";
import type { HostSpec } from "../schema/host.ts";
import { URL_PATH_MESSAGE, URL_PATH_PATTERN } from "../schema/safe.ts";

export const TRAEFIK_PROBE_ATTEMPTS = 30;

export const TRAEFIK_PROBE_DELAY_S = 2;

/** A probe path: a leading `/`, and (a second fence behind the schema's `UrlPath`) URL characters only. */
export function probePath(healthPath: string): string {
  const path = healthPath.startsWith("/") ? healthPath : `/${healthPath}`;
  if (!URL_PATH_PATTERN.test(path))
    throw new Error(
      `health path ${JSON.stringify(path.slice(0, 80))} is not a URL path: ${URL_PATH_MESSAGE}`,
    );
  return path;
}

/**
 * Where the host's Traefik answers, as the host itself reaches it: `localhost:80` on a server, and the
 * loopback port a machine host names (`transport.local.port`) on one.
 */
export function traefikOrigin(spec: HostSpec): string {
  const bind = machineProvider(spec).webBind(spec);
  if (!bind) return "localhost:80";
  const port = bind.slice(bind.lastIndexOf(":") + 1);
  return `localhost:${port}`;
}

/** Prints `traefik-code=<http code>` once a router answers, or after the window. */
export function traefikProbeScript(
  hostname: string,
  healthPath = "/",
  origin = "localhost:80",
): string {
  const path = probePath(healthPath);
  // The Host header and the URL are each ONE single-quoted word: a health path
  // is a member's text, and nothing in it may be read by the host's shell.
  const hostHeader = shellQuote(`Host: ${hostname}`);
  const url = shellQuote(`http://${origin}${path}`);
  return `set -u
CODE=000
for i in $(seq 1 ${TRAEFIK_PROBE_ATTEMPTS}); do
  CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H ${hostHeader} ${url} 2>/dev/null || echo 000)
  if [ "$CODE" != "404" ] && [ "$CODE" != "000" ]; then break; fi
  sleep ${TRAEFIK_PROBE_DELAY_S}
done
echo "traefik-code=$CODE"
if [ "$CODE" = "404" ] || [ "$CODE" = "000" ]; then
  echo "--- traefik logs ---"; docker logs traefik --tail 30 2>&1 || true
fi
`;
}

export function parseTraefikProbe(output: string): {
  code: string;
  routed: boolean;
} {
  const m = /^traefik-code=(\d{3})$/m.exec(output);
  const code = m?.[1] ?? "000";
  return { code, routed: code !== "404" && code !== "000" };
}
