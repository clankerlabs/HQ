import * as pulumi from "@pulumi/pulumi";
import type { ProviderContext } from "../context.js";
import { AWS_PROVIDER_VERSION } from "../compute/aws.js";
import { RawResource } from "../raw.js";

/**
 * `dns.provider: route53` — ONE wildcard record per zone, a resource of the
 * host program, pointing at the host's address. Every name the engine serves
 * (`dev-{user}.<zone>`, `{port}-dev-{user}.<zone>`, the gateway's, the app's)
 * is one label under a zone, so the wildcard covers them all and a provision or
 * a teardown writes nothing: no per-name API call, no ownership tag to assert,
 * no record left behind.
 *
 * The record is NOT protected: it points at this host's address, so it must
 * leave with the host (`host down`) — a wildcard left pointing at a released
 * address is a name anyone who is next given that address can answer for. An
 * accidental deletion is still stopped where every DNS deletion is, at the
 * plan gate (`host/dns-gate.ts`).
 *
 * It needs an ingress that answers at the host's own address (`direct`): a
 * tunnel's names are aliases of the tunnel, which a wildcard A record cannot be.
 */
export function declareRoute53Wildcards(
  ctx: ProviderContext,
  serverIp: pulumi.Output<string> | undefined,
): void {
  const { spec, names } = ctx;
  const r53 = spec.dns.route53;
  if (spec.dns.provider !== "route53" || !r53)
    throw new Error("declareRoute53Wildcards needs `dns.provider: route53`");
  if (!serverIp)
    throw new Error(
      `host ${spec.id}: dns.provider route53 points names at the host's address, and this host has none`,
    );
  spec.dns.zones.forEach((zone, i) => {
    new RawResource(
      "aws:route53/record:Record",
      i === 0 ? names.wildcardRecord : `${names.wildcardRecord}-${i + 1}`,
      {
        zoneId: r53.hostedZoneId,
        name: `*.${zone}`,
        type: "A",
        ttl: 300,
        records: [serverIp],
      },
      [],
      { version: AWS_PROVIDER_VERSION },
    );
  });
}
