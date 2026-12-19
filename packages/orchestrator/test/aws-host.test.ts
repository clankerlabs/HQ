import {
  installMocks,
  resolve,
  runProgram,
} from "./helpers/host-pulumi-mock.js";
import { freshSpec, LEAK_CANARIES, TEST_SECRETS } from "./helpers/specs.js";
import { buildHostProgram } from "../src/program.js";
import { machineProvider } from "../src/providers/machine/index.js";
import { dnsProvider } from "../src/providers/dns/index.js";
import {
  awsUbuntuParameter,
  AWS_PROVIDER_VERSION,
  securityGroupIngress,
} from "../src/providers/machine/aws.js";
import { hostProviderKeys } from "../src/providers/packages.js";
import { programLogicalNames } from "../src/host/layout.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import { adoptedIgnores } from "../src/infra/host-entry.js";
import { stateFor } from "../src/infra/state.js";

/**
 * `machine.provider: aws` + `dns.provider: route53`: a host on one cloud
 * account. Mocked here (no account, no CLI); the real binary against a mock
 * AWS is a test of its own, and a real account is open.
 */
const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
const awsInput = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
    ...base,
    machine: {
      provider: "aws",
      aws: { region: "eu-west-1" },
      firewall: { web: true },
    },
    runtime: "compose",
    transport: { provider: "ssh" },
    ingress: { provider: "direct", tls: { email: "ops@acme.example" } },
    dns: {
      provider: "route53",
      zones: ["acme.example"],
      route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
    },
    state: {
      provider: "orchestrator",
      orchestrator: { backend: "s3", region: "eu-west-1", app: "acme-hosts" },
    },
    ...over,
  }) as HostSpecInput;
const aws = HostSpecSchema.parse(awsInput());

describe("the aws machine provider", () => {
  it("creates the server, owns the firewall, logs in as the image's sudo user", () => {
    const p = machineProvider(aws);
    expect(p.id).toBe("aws");
    expect(p.createsServer).toBe(true);
    expect(p.ownsFirewall).toBe(true);
    expect(p.sshUser(aws)).toBe("ubuntu");
    expect(p.staticAddress(aws)).toBeUndefined();
    expect(p.firstBootScript(aws)).toBeUndefined();
  });

  it("uses the environment's own credentials unless the spec names stored keys", () => {
    const p = machineProvider(aws);
    expect(p.credentialEnv(aws, () => "never-asked")).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(p.preflightSecrets(aws)).toEqual([]);
    expect(requiredSecrets(aws).map((s) => s.name)).not.toEqual(
      expect.arrayContaining(["hetznerToken", "cloudflareApiKey"]),
    );

    const keyed = HostSpecSchema.parse(
      awsInput({
        machine: {
          provider: "aws",
          aws: {
            region: "eu-west-1",
            credentialsFrom: {
              accessKeyId: "secret:awsAccessKeyId",
              secretAccessKey: "secret:awsSecretAccessKey",
            },
          },
          firewall: { web: true },
        },
        runtime: "compose",
        transport: { provider: "ssh" },
      }),
    );
    expect(
      machineProvider(keyed).credentialEnv(keyed, (ref) => `v(${ref})`),
    ).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "v(secret:awsAccessKeyId)",
      AWS_SECRET_ACCESS_KEY: "v(secret:awsSecretAccessKey)",
    });
    expect(
      machineProvider(keyed)
        .preflightSecrets(keyed)
        .map((s) => s.ref),
    ).toEqual(["secret:awsAccessKeyId", "secret:awsSecretAccessKey"]);
  });

  it("initialises the aws provider and nothing of another vendor", () => {
    expect(hostProviderKeys(aws)).toEqual(["aws"]);
    expect(stateFor(aws, {}).home).toBe("aws");
  });

  it("turns the shared firewall rules into security-group rules", () => {
    expect(
      securityGroupIngress([
        {
          direction: "in",
          protocol: "icmp",
          sourceIps: ["0.0.0.0/0", "::/0"],
          description: "ping",
        },
        {
          direction: "in",
          protocol: "tcp",
          port: "443",
          sourceIps: ["0.0.0.0/0", "::/0"],
          description: "https",
        },
        {
          direction: "in",
          protocol: "udp",
          port: "60000-61000",
          sourceIps: ["0.0.0.0/0"],
          description: "mosh",
        },
      ]),
    ).toEqual([
      {
        protocol: "icmp",
        fromPort: -1,
        toPort: -1,
        cidrBlocks: ["0.0.0.0/0"],
        ipv6CidrBlocks: ["::/0"],
        description: "ping",
      },
      {
        protocol: "tcp",
        fromPort: 443,
        toPort: 443,
        cidrBlocks: ["0.0.0.0/0"],
        ipv6CidrBlocks: ["::/0"],
        description: "https",
      },
      {
        protocol: "udp",
        fromPort: 60000,
        toPort: 61000,
        cidrBlocks: ["0.0.0.0/0"],
        ipv6CidrBlocks: [],
        description: "mosh",
      },
    ]);
  });

  it("a running instance is never replaced for its first-boot script or a newer image", () => {
    expect(adoptedIgnores("aws:ec2/instance:Instance")).toEqual([
      "userData",
      "ami",
    ]);
  });
});

describe("the aws host program (mocked)", () => {
  beforeAll(() => installMocks());

  it("declares a key pair, a security group, an instance, a static address and one wildcard record", async () => {
    const { run, outputs } = await runProgram(
      buildHostProgram({ spec: aws, secrets: TEST_SECRETS }),
    );
    expect(run.resources.map((r) => `${r.name} ${r.type}`).sort()).toEqual([
      "host aws:ec2/instance:Instance",
      "host-address aws:ec2/eip:Eip",
      "host-firewall aws:ec2/securityGroup:SecurityGroup",
      "host-ssh-key aws:ec2/keyPair:KeyPair",
      "host-wildcard-dns aws:route53/record:Record",
    ]);
    for (const r of run.resources)
      expect(programLogicalNames(aws)).toContain(r.name);

    // The address every name points at is the STATIC one, not the instance's own.
    expect(await resolve(outputs.serverIp)).toBe("203.0.113.77");
    expect(outputs.tunnelId).toBeUndefined();

    const host = run.byName("host").inputs;
    expect(host.ami).toBe(
      "ami-from(/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id)",
    );
    expect(awsUbuntuParameter("arm64")).toContain("/arm64/");
    expect(host.instanceType).toBe("t3.large");
    expect(host.metadataOptions).toEqual({
      httpTokens: "required",
      httpEndpoint: "enabled",
    });
    expect(host.rootBlockDevice).toEqual({
      volumeSize: 80,
      volumeType: "gp3",
      encrypted: true,
    });
    expect(host.vpcSecurityGroupIds).toEqual(["sg-0123"]);
    expect(run.byName("host").protect).toBe(false);

    const ingress = run.byName("host-firewall").inputs.ingress as {
      protocol: string;
      fromPort: number;
    }[];
    expect(ingress.map((r) => `${r.protocol}/${r.fromPort}`).sort()).toEqual([
      "icmp/-1",
      "tcp/443",
      "tcp/80",
    ]);

    const record = run.byName("host-wildcard-dns");
    expect(record.inputs).toMatchObject({
      zoneId: "Z0123456789ABCDEFGHIJ",
      name: "*.acme.example",
      type: "A",
      records: ["203.0.113.77"],
    });
    // It leaves with the host: a wildcard at a released address is a takeover.
    expect(record.protect).toBe(false);

    const everything = JSON.stringify(run.resources);
    for (const canary of LEAK_CANARIES)
      expect(everything).not.toContain(canary);
    expect(AWS_PROVIDER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("an image id is used as is; a parameter is looked up", async () => {
    const run = async (ami: string) =>
      (
        await runProgram(
          buildHostProgram({
            spec: HostSpecSchema.parse(
              awsInput({
                machine: {
                  provider: "aws",
                  aws: { region: "eu-west-1", ami },
                  firewall: { web: true },
                },
                runtime: "compose",
                transport: { provider: "ssh" },
              }),
            ),
            secrets: TEST_SECRETS,
          }),
        )
      ).run.byName("host").inputs.ami;
    expect(await run("ami-0abc1234def567890")).toBe("ami-0abc1234def567890");
    expect(await run("ssm:/acme/golden/ami-id")).toBe(
      "ami-from(/acme/golden/ami-id)",
    );
    expect(
      HostSpecSchema.safeParse(
        awsInput({
          machine: {
            provider: "aws",
            aws: { region: "eu-west-1", ami: "ubuntu-24.04" },
            firewall: { web: true },
          },
          runtime: "compose",
          transport: { provider: "ssh" },
        }),
      ).success,
    ).toBe(false);
  });

  it("a second zone gets its own wildcard record, under a name the ownership check knows", async () => {
    const two = HostSpecSchema.parse(
      awsInput({
        dns: {
          provider: "route53",
          zones: ["acme.example", "acme.dev"],
          route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
        },
      }),
    );
    const { run } = await runProgram(
      buildHostProgram({ spec: two, secrets: TEST_SECRETS }),
    );
    expect(run.byName("host-wildcard-dns-2").inputs.name).toBe("*.acme.dev");
    expect(programLogicalNames(two)).toContain("host-wildcard-dns-2");
  });
});

describe("the route53 dns provider", () => {
  it("holds no credential of its own and writes nothing per name", async () => {
    const p = dnsProvider(aws);
    expect(p.id).toBe("route53");
    expect(p.preflightSecrets(aws)).toEqual([]);
    expect(p.programEnv(aws, () => "x")).toEqual({});
    const lines: string[] = [];
    const fetched: unknown[] = [];
    const result = await p.reconcile({
      desired: ["dev-alice.acme.example", "5000-dev-alice.acme.example"],
      zone: "acme.example",
      log: (l: string) => lines.push(l),
      fetch: ((...a: unknown[]) => {
        fetched.push(a);
        throw new Error("no network call is expected");
      }) as never,
    } as never);
    expect(fetched).toEqual([]);
    expect(result.created).toEqual([]);
    expect(result.unchanged).toHaveLength(2);
    expect(lines.join("\n")).toContain("wildcard");
  });
});

describe("schema refusals", () => {
  const issues = (input: HostSpecInput) =>
    (HostSpecSchema.safeParse(input).error?.issues ?? []).map((i) => i.message);

  it("aws needs its block; route53 needs a hosted zone and the direct ingress", () => {
    expect(
      issues(
        awsInput({
          machine: { provider: "aws", firewall: { web: true } },
          runtime: "compose",
          transport: { provider: "ssh" },
        }),
      ).join("\n"),
    ).toContain("needs an `aws` block");
    expect(
      issues(
        awsInput({ dns: { provider: "route53", zones: ["acme.example"] } }),
      ).join("\n"),
    ).toContain("route53.hostedZoneId");
    expect(
      issues(
        awsInput({
          ingress: { provider: "cloudflare-tunnel", accountId: "a" },
        }),
      ).join("\n"),
    ).toContain("needs `ingress.provider: direct`");
  });

  it("the state bucket and the instance share one region; direct ingress needs the web ports open", () => {
    expect(
      issues(
        awsInput({
          state: {
            provider: "orchestrator",
            orchestrator: { backend: "s3", region: "us-east-1", app: "a" },
          },
        }),
      ).join("\n"),
    ).toContain("must be the instance's (eu-west-1)");
    expect(
      issues(
        awsInput({
          machine: { provider: "aws", aws: { region: "eu-west-1" } },
          runtime: "compose",
          transport: { provider: "ssh" },
        }),
      ).join("\n"),
    ).toContain("firewall.web");
  });
});
