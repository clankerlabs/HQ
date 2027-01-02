import { z } from "zod";
import { SecretRef } from "./refs.ts";
import { ImageRef } from "./safe.ts";

/** The stored name of the cache's key, unless the host spec names another. */
export const CHECK_CACHE_KEY = "checkCacheToken";

/**
 * The server of a host's check cache (`gateway.checkCache`): the release this engine was tried with, by digest.
 * A newer one comes with an engine release.
 */
export const CHECK_CACHE_IMAGE =
  "ducktors/turborepo-remote-cache:3.0.8@sha256:596f0eff7d01afd2517df95f865722b976b4ce02c0f8dfef64c5750c40856f45";

export const CheckCache = z
  .object({
    host: z
      .string()
      .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "a fully-qualified hostname")
      .describe(
        "The hostname the cache answers, under one of `dns.zones`. For example `cache.example.com`. A name of its own, so a sandbox platform can add the key to the requests of this one host.",
      ),
    tokenFrom: SecretRef.default(
      `secret:${CHECK_CACHE_KEY}` as z.infer<typeof SecretRef>,
    ).describe(
      "The key every client of the cache sends (`TURBO_TOKEN`). You make it, because your pipeline and your sandboxes hold the same one. Whoever has it can record that a check passed, so give it only to what may push to your main branch.",
    ),
    keepDays: z
      .int()
      .min(1)
      .max(365)
      .default(30)
      .describe("Days a result is kept."),
    image: ImageRef.default(CHECK_CACHE_IMAGE).describe(
      "The image it runs, with its digest. The default is the release this engine was tried with; name another only to run a mirror of it.",
    ),
  })
  .strict();

/** What is wrong with a host's `gateway.checkCache`, one line for each thing (the checks a schema field cannot make). */
export function checkCacheProblems(
  spec: {
    dns: { zones: readonly string[] };
    ingress: { provider: string };
    gateway?:
      | {
          remote?: boolean | undefined;
          cluster?: unknown;
          checkCache?: { host: string } | undefined;
        }
      | undefined;
  },
  /** The names the host answers already. */
  taken: readonly string[],
): string[] {
  const g = spec.gateway;
  if (!g?.checkCache) return [];
  const { host } = g.checkCache;
  const out: string[] = [];
  if (g.remote || g.cluster !== undefined)
    out.push(
      `\`gateway.checkCache\` runs beside one gateway: drop \`gateway.${g.remote ? "remote" : "cluster"}\`, or put the cache on another host`,
    );
  if (
    !["cloudflare-tunnel", "direct", "caddy-direct"].includes(
      spec.ingress.provider,
    )
  )
    out.push(
      `\`gateway.checkCache\` needs a public name, which \`ingress.provider: ${spec.ingress.provider}\` does not give it: use \`cloudflare-tunnel\`, \`direct\` or \`caddy-direct\``,
    );
  if (!spec.dns.zones.some((z) => host.endsWith(`.${z}`)))
    out.push(
      `\`gateway.checkCache.host\` must be under one of dns.zones [${spec.dns.zones.join(", ")}]`,
    );
  if (taken.includes(host))
    out.push(
      `\`gateway.checkCache.host\` is \`${host}\`, a name this host already answers: the cache needs one of its own, for example \`cache.${spec.dns.zones[0]}\``,
    );
  return out;
}
