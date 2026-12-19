import * as pulumi from "@pulumi/pulumi";
import { secretValue, type ProviderContext } from "../context.js";
import { sshSettings } from "../../schema/host.js";
import { RawResource } from "../raw.js";
import { firewallRules, type FirewallRule } from "./firewall.js";

/**
 * The AWS provider version: the one the infrastructure binary's own platform
 * carries. Naming another would install a second copy beside it.
 */
export const AWS_PROVIDER_VERSION = "7.20.0";
export const AWS_PROVIDER_KEY = "aws";

/**
 * Ubuntu 24.04 (the release the converge targets) from the vendor's PUBLIC
 * parameter, so no image id is pinned per region. It is looked up when the
 * program runs; a newer image behind it never touches a running host
 * (`adoptedIgnores`: `ami`).
 */
export function awsUbuntuParameter(architecture: "amd64" | "arm64"): string {
  return `/aws/service/canonical/ubuntu/server/24.04/stable/current/${architecture}/hvm/ebs-gp3/ami-id`;
}

/** The image id a public (or the owner's own) parameter holds, read when the program runs. */
function lookupAmi(parameter: string): pulumi.Output<string> {
  return pulumi.output(
    pulumi.runtime
      .invoke(
        "aws:ssm/getParameter:getParameter",
        { name: parameter },
        { version: AWS_PROVIDER_VERSION },
      )
      .then((r: { value?: string }) => {
        if (!r.value)
          throw new Error(
            `the image parameter ${parameter} has no value in this region — set \`machine.aws.ami\``,
          );
        return r.value;
      }),
  );
}

/** `ami-…` is used as is; `ssm:<parameter>` and the default are looked up. */
function resolveAmi(aws: {
  ami?: string | undefined;
  architecture: "amd64" | "arm64";
}): pulumi.Input<string> {
  if (aws.ami?.startsWith("ssm:")) return lookupAmi(aws.ami.slice(4));
  return aws.ami ?? lookupAmi(awsUbuntuParameter(aws.architecture));
}

/** The login AWS's Ubuntu images give (sudo-capable; root logins are refused there). */
export const AWS_SSH_USER = "ubuntu";

const OPTS = { version: AWS_PROVIDER_VERSION } as const;

/** One security-group ingress rule per firewall rule: the SAME list every cloud gets. */
export function securityGroupIngress(rules: FirewallRule[]) {
  return rules.map((r) => {
    const [from, to] =
      r.protocol === "icmp"
        ? [-1, -1]
        : (r.port ?? "").includes("-")
          ? (r.port!.split("-").map(Number) as [number, number])
          : [Number(r.port), Number(r.port)];
    return {
      protocol: r.protocol,
      fromPort: from,
      toPort: to,
      cidrBlocks: r.sourceIps.filter((ip) => !ip.includes(":")),
      ipv6CidrBlocks: r.sourceIps.filter((ip) => ip.includes(":")),
      description: r.description.slice(0, 255),
    };
  });
}

/**
 * `machine.provider: aws` — a key pair, a security group, an instance and a
 * static address, in the account's default VPC. The same shape as the Hetzner
 * host: the public key from the secrets provider, the secret-free first-boot
 * script as user data, nothing protected (the host is built by this program and
 * removed by `host down`), and a firewall that opens only what the spec's
 * `machine.firewall` lines say (ICMP otherwise).
 *
 * Differences that are AWS's, not ours: the login is `ubuntu` with sudo; the
 * instance metadata service requires session tokens (IMDSv2), so a request
 * forged from inside a container cannot read the instance role; and the public
 * address is an Elastic IP, because an instance's own address changes on a
 * stop/start and every DNS record points at it.
 */
export function declareAwsHost(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  const { spec, names, cloud } = ctx;
  const aws = spec.machine.aws;
  if (spec.machine.provider !== "aws" || !aws)
    throw new Error("declareAwsHost needs `machine.provider: aws`");

  const key = new RawResource(
    "aws:ec2/keyPair:KeyPair",
    names.sshKey,
    {
      keyName: cloud.sshKey,
      publicKey: secretValue(
        ctx,
        sshSettings(spec).publicKey,
        "the host root public key",
      ).trim(),
    },
    ["keyName"],
    OPTS,
  );

  const firewall = new RawResource(
    "aws:ec2/securityGroup:SecurityGroup",
    names.firewall,
    {
      name: cloud.firewall,
      description: `orchestrator host ${spec.id}`,
      ingress: securityGroupIngress(firewallRules(ctx)),
      egress: [
        {
          protocol: "-1",
          fromPort: 0,
          toPort: 0,
          cidrBlocks: ["0.0.0.0/0"],
          ipv6CidrBlocks: ["::/0"],
          description: "outbound",
        },
      ],
      tags: { Name: cloud.firewall },
    },
    ["id"],
    OPTS,
  );

  const server = new RawResource(
    "aws:ec2/instance:Instance",
    names.server,
    {
      ami: resolveAmi(aws),
      instanceType: aws.instanceType,
      keyName: key.out("keyName"),
      vpcSecurityGroupIds: [firewall.out("id")],
      userData: ctx.cloudInit,
      rootBlockDevice: {
        volumeSize: aws.diskGb,
        volumeType: "gp3",
        encrypted: true,
      },
      metadataOptions: { httpTokens: "required", httpEndpoint: "enabled" },
      tags: { Name: cloud.server },
    },
    ["id"],
    OPTS,
  );

  const address = new RawResource(
    "aws:ec2/eip:Eip",
    names.address,
    {
      domain: "vpc",
      instance: server.out("id"),
      tags: { Name: cloud.server },
    },
    ["publicIp"],
    OPTS,
  );

  return { serverIp: address.out("publicIp") };
}

/**
 * The first-boot script runs once; an edit to it (or a newer image behind the
 * default) must not stop, start or replace a running host
 * (`providers/ignored-inputs.ts`).
 */
export const AWS_IGNORED_INPUTS: Readonly<Record<string, string[]>> = {
  "aws:ec2/instance:Instance": ["userData", "ami"],
};
