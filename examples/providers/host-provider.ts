/**
 * A host provider of your own: what `compute.provider: custom` and
 * `dns.provider: custom` point at (examples/.hq/hosts/custom.yml).
 *
 * This one declares a server, its firewall, its key, a static address and one
 * DNS record per developer name. It is written against one cloud's package so
 * that CI can run it for real (against a mock of that cloud); the shape is the
 * same for any cloud that has an infrastructure provider package:
 *
 *   1. import the package, and list it under `providers:` in the host spec;
 *   2. create your resources, named with `ctx.names`;
 *   3. return the address the server answers on.
 *
 * Everything after the server exists (logging in, configuring it, the
 * containers, the sign-in) is the engine's, and the same on every cloud.
 */
import * as aws from "@pulumi/aws";
import type { HostProvider } from "@clankerlabs/orchestrator";

const provider: HostProvider = {
  compute: {
    declare(ctx) {
      const key = new aws.ec2.KeyPair(ctx.names.sshKey, {
        keyName: ctx.cloudNames.sshKey,
        publicKey: ctx.publicKey,
      });

      // `ctx.firewall` is what the spec's `compute.firewall` lines ask for.
      const firewall = new aws.ec2.SecurityGroup(ctx.names.firewall, {
        name: ctx.cloudNames.firewall,
        description: `host ${ctx.host.id}`,
        ingress: ctx.firewall.map((rule) => {
          const [from, to] =
            rule.protocol === "icmp"
              ? [-1, -1]
              : (rule.port ?? "").includes("-")
                ? rule.port!.split("-").map(Number)
                : [Number(rule.port), Number(rule.port)];
          return {
            protocol: rule.protocol,
            fromPort: from,
            toPort: to,
            cidrBlocks: rule.sourceIps.filter((ip) => !ip.includes(":")),
            ipv6CidrBlocks: rule.sourceIps.filter((ip) => ip.includes(":")),
            description: rule.description,
          };
        }),
        egress: [
          { protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] },
        ],
      });

      const server = new aws.ec2.Instance(ctx.names.server, {
        ami: String(ctx.settings.image),
        instanceType: String(ctx.settings.size),
        keyName: key.keyName,
        vpcSecurityGroupIds: [firewall.id],
        // The engine's first-boot script. It holds no secret.
        userData: ctx.firstBoot,
        tags: { Name: ctx.cloudNames.server },
      });

      // A static address, so every name keeps pointing at the host.
      const address = new aws.ec2.Eip(ctx.names.address, {
        domain: "vpc",
        instance: server.id,
      });
      return { serverIp: address.publicIp };
    },
  },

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
