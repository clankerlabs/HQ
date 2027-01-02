import type { HostSpec } from "../schema/host.ts";
import { mergedCompose } from "./tools.ts";

/**
 * The check cache of a host (`gateway.checkCache`): a Turborepo remote cache, which keeps the results of
 * checks that passed (docs/check-cache.md).
 *
 * Like the tools server (host/tools.ts) it is part of what the gateway's files declare: a service of the
 * Compose file and a router of the route file. NOTHING WAITS FOR IT, though: a client that cannot reach
 * the cache runs its checks, so a cache that does not answer is a warning of the converge and not its failure. Its
 * results can be made again, so no backup and no move of a host carries them.
 */
export const CHECK_CACHE_CONTAINER = "check-cache";
const PORT = 3000;
const ROUTES = "&& PathPrefix(`/v8/artifacts`)";

/** The gateway's Compose file with the cache's service, key and volume in it. */
export function withCheckCacheServices(
  spec: HostSpec,
  gateway: string,
  template: string,
): string {
  const cache = spec.gateway?.checkCache;
  if (!cache) return gateway;
  let text = template;
  for (const [marker, value] of Object.entries({
    "@@CHECK_CACHE_IMAGE@@": cache.image,
    "@@CHECK_CACHE_KEEP_DAYS@@": String(cache.keepDays),
  })) {
    if (!text.includes(marker))
      throw new Error(
        `packages/orchestrator/host/docker-compose.check-cache.yml has no ${marker} marker to substitute`,
      );
    text = text.split(marker).join(value);
  }
  return mergedCompose(gateway, text, "docker-compose.check-cache.yml", [
    "services",
    "secrets",
    "volumes",
  ]);
}

/** The cache's key as one more of the gateway's 0400 files. */
export function checkCacheSecretFiles(
  spec: HostSpec,
  key: string | undefined,
): { name: string; content: string }[] {
  const cache = spec.gateway?.checkCache;
  if (!cache) return [];
  if (!key)
    throw new Error(
      `host ${spec.id}: \`gateway.checkCache\` needs its key (\`${cache.tokenFrom}\`), and the converge was given none`,
    );
  // The server splits its setting at commas, and a client sends the key as one word of a header.
  if (!/^[\x21-\x2b\x2d-\x7e]{24,}$/.test(key))
    throw new Error(
      `host ${spec.id}: the key of \`gateway.checkCache\` is one word of 24 characters or more, without a comma: make it with \`openssl rand -hex 32\``,
    );
  return [{ name: "check_cache_token", content: key }];
}

/** The gateway's route file with the cache's router in it, before the ingress is attached. */
export function withCheckCacheRoute(spec: HostSpec, route: string): string {
  const cache = spec.gateway?.checkCache;
  if (!cache) return route;
  const middlewares = "\n  middlewares:\n";
  const services = "\n  services:\n";
  if (!route.includes(middlewares) || !route.includes(services))
    throw new Error(
      "packages/orchestrator/host/traefik.gateway.yml has no middlewares or services to add the check cache to",
    );
  // Only what a client asks: the clean-up is a route the container asks of itself.
  return route
    .replace(
      middlewares,
      () => `
    check-cache:
      rule: "Host(\`${cache.host}\`) ${ROUTES}"
      entryPoints:
        - web
      middlewares:
        - gateway-hsts
      service: check-cache-svc${middlewares}`,
    )
    .replace(
      services,
      () => `${services}    check-cache-svc:
      loadBalancer:
        servers:
          - url: "http://${CHECK_CACHE_CONTAINER}:${PORT}"
`,
    );
}

/** Reads, before the route file is written again, the name the last converge gave the cache. */
export const CHECK_CACHE_NAME_BEFORE = `CACHE_WAS=$(sed -n 's/^ *rule: "Host(.\\([a-z0-9.-]*\\).) ${ROUTES.replace(/[`/]/g, ".")}"$/\\1/p' "$DIR/dynamic/gateway.yml" 2>/dev/null | head -n 1 || true)
`;
/** Says that name when it is not this converge's: the engine takes its public record back. */
export const checkCacheNameGone = (spec: HostSpec): string =>
  `if [ -n "$CACHE_WAS" ] && [ "$CACHE_WAS" != "${spec.gateway?.checkCache?.host ?? ""}" ]; then echo "check-cache-name-gone=$CACHE_WAS"; fi
`;

/** What the converge said of the cache: whether it answers, and the name it no longer has. */
export const checkCacheResult = (output: string) => ({
  ready: /^check-cache-ready=yes$/m.test(output),
  gone: /^check-cache-name-gone=([a-z0-9.-]+)$/m.exec(output)?.[1],
});

/** After the gateway is routed: whether the cache answers. It never stops the converge. */
export function renderCheckCacheSection(spec: HostSpec): string {
  const cache = spec.gateway?.checkCache;
  if (!cache) return "";
  return `
# ── check cache: ${cache.host} ───────────────────────────────────────────────
CACHE_READY=no
for _ in $(seq 1 20); do
  if docker exec ${CHECK_CACHE_CONTAINER} node -e "fetch('http://127.0.0.1:${PORT}/v8/artifacts/status').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null </dev/null; then
    CACHE_READY=yes
    break
  fi
  sleep 2
done
if [ "$CACHE_READY" = yes ]; then
  echo "check-cache-ready=yes"
else
  echo "::warning::the check cache (${cache.host}) does not answer; everything else is up, and pipelines run every check without it" >&2
  docker logs --tail 20 ${CHECK_CACHE_CONTAINER} 2>&1 || true
fi
`;
}
