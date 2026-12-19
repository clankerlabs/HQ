/**
 * A host provider of your own: what `dns.provider: custom` points at
 * (examples/.hq/hosts/custom.yml).
 *
 * This one declares one DNS record per developer name. It is written against
 * one cloud's package so that CI can run it for real (against a mock of that
 * cloud); the shape is the same for any DNS host that has an infrastructure
 * provider package:
 *
 *   1. import the package, and list it under `providers:` in the host spec;
 *   2. create your records, named with `ctx.names.extra(name)`;
 *   3. return nothing: the engine removes a name that is no longer passed.
 *
 * A machine of your own is not a module: see examples/providers/machine-program.mjs.
 */
import * as aws from "@pulumi/aws";
import type { HostProvider } from "@clankerlabs/orchestrator";

const provider: HostProvider = {
  dns: {
    // One record per name a developer holds now. A name that is no longer
    // passed is removed by the engine: there is nothing to delete here.
    podRecords(ctx, pod) {
      for (const name of pod.names)
        new aws.route53.Record(ctx.names.extra(name), {
          zoneId: String(ctx.settings.zoneId),
          name,
          type: pod.target.type,
          ttl: 60,
          records: [pod.target.content],
        });
    },
  },
};

export default provider;
