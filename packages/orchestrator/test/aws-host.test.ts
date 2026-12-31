import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { resolve, runProgram } from "./helpers/pulumi-monitor.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import { freshSpec, LEAK_CANARIES, TEST_SECRETS } from "./helpers/specs.ts";
import { buildHostProgram } from "../src/host/program.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { dnsProvider } from "../src/providers/dns/index.ts";
import {
  awsUbuntuParameter,
  AWS_PROVIDER_VERSION,
  securityGroupIngress,
} from "../src/providers/machine/aws.ts";
import { programLogicalNames } from "../src/host/layout.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import { ignoredInputs } from "../src/providers/ignored-inputs.ts";
import { stateFor } from "../src/infra/state.ts";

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
      backend: "s3",
      region: "eu-west-1",
      bucket: "acme-state",
      app: "acme-hosts",
    },
    ...over,
  }) as HostSpecInput;
const aws = HostSpecSchema.parse(awsInput());

describe("the aws machine provider", () => {
  it("creates the server, owns the firewall, logs in as the image's sudo user", () => {
    const p = machineProvider(aws);
    assert.equal(p.id, "aws");
    assert.equal(p.createsServer, true);
    assert.equal(p.ownsFirewall, true);
    assert.equal(p.sshUser(aws), "ubuntu");
    assert.equal(p.staticAddress(aws), undefined);
    assert.equal(p.firstBootScript(aws), undefined);
  });

  it("uses the environment's own credentials unless the spec names stored keys", () => {
    const p = machineProvider(aws);
    assert.deepEqual(
      p.credentialEnv(aws, () => "never-asked"),
      {
        AWS_REGION: "eu-west-1",
        AWS_DEFAULT_REGION: "eu-west-1",
      },
    );
    assert.deepEqual(p.preflightSecrets(aws), []);
    for (const foreign of ["hetznerToken", "cloudflareApiKey"])
      assert.ok(
        !requiredSecrets(aws)
          .map((s) => s.name)
          .includes(foreign),
        foreign,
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
    assert.deepEqual(
      machineProvider(keyed).credentialEnv(keyed, (ref) => `v(${ref})`),
      {
        AWS_REGION: "eu-west-1",
        AWS_DEFAULT_REGION: "eu-west-1",
        AWS_ACCESS_KEY_ID: "v(secret:awsAccessKeyId)",
        AWS_SECRET_ACCESS_KEY: "v(secret:awsSecretAccessKey)",
      },
    );
    assert.deepEqual(
      machineProvider(keyed)
        .preflightSecrets(keyed)
        .map((s) => s.ref),
      ["secret:awsAccessKeyId", "secret:awsSecretAccessKey"],
    );
  });

  it("keeps its state in the owner's own bucket", () => {
    assert.equal(stateFor(aws, {}).backend, "s3");
  });

  it("turns the shared firewall rules into security-group rules", () => {
    assert.deepEqual(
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
      [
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
      ],
    );
  });

  it("a running instance is never replaced for its first-boot script or a newer image", () => {
    assert.deepEqual(ignoredInputs("aws:ec2/instance:Instance"), [
      "userData",
      "ami",
    ]);
  });
});

describe("the aws host program (mocked)", () => {
  before(() => installMocks());

  it("declares a key pair, a security group, an instance, a static address and one wildcard record", async () => {
    const { run, outputs } = await runProgram(
      buildHostProgram({ spec: aws, secrets: TEST_SECRETS }),
    );
    assert.deepEqual(run.resources.map((r) => `${r.name} ${r.type}`).sort(), [
      "host aws:ec2/instance:Instance",
      "host-address aws:ec2/eip:Eip",
      "host-firewall aws:ec2/securityGroup:SecurityGroup",
      "host-ssh-key aws:ec2/keyPair:KeyPair",
      "host-wildcard-dns aws:route53/record:Record",
    ]);
    for (const r of run.resources)
      assert.ok(programLogicalNames(aws).has(r.name));

    // The address every name points at is the STATIC one, not the instance's own.
    assert.equal(await resolve(outputs.serverIp), "203.0.113.77");
    assert.equal(outputs.tunnelId, undefined);

    const host = run.byName("host").inputs;
    assert.equal(
      host.ami,
      "ami-from(/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id)",
    );
    assert.ok(awsUbuntuParameter("arm64").includes("/arm64/"));
    assert.equal(host.instanceType, "t3.large");
    assert.deepEqual(host.metadataOptions, {
      httpTokens: "required",
      httpEndpoint: "enabled",
    });
    assert.deepEqual(host.rootBlockDevice, {
      volumeSize: 80,
      volumeType: "gp3",
      encrypted: true,
    });
    assert.deepEqual(host.vpcSecurityGroupIds, ["sg-0123"]);
    assert.equal(run.byName("host").protect, false);

    const ingress = run.byName("host-firewall").inputs.ingress as {
      protocol: string;
      fromPort: number;
    }[];
    assert.deepEqual(ingress.map((r) => `${r.protocol}/${r.fromPort}`).sort(), [
      "icmp/-1",
      "tcp/443",
      "tcp/80",
    ]);

    const record = run.byName("host-wildcard-dns");
    assertParts(record.inputs, {
      zoneId: "Z0123456789ABCDEFGHIJ",
      name: "*.acme.example",
      type: "A",
      records: ["203.0.113.77"],
    });
    assert.equal((record.inputs.records as unknown[]).length, 1);
    // It leaves with the host: a wildcard at a released address is a takeover.
    assert.equal(record.protect, false);

    const everything = JSON.stringify(run.resources);
    for (const canary of LEAK_CANARIES)
      assert.ok(!everything.includes(canary), everything);
    assert.match(AWS_PROVIDER_VERSION, /^\d+\.\d+\.\d+$/);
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
    assert.equal(await run("ami-0abc1234def567890"), "ami-0abc1234def567890");
    assert.equal(
      await run("ssm:/acme/golden/ami-id"),
      "ami-from(/acme/golden/ami-id)",
    );
    assert.equal(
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
      false,
    );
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
    assert.equal(run.byName("host-wildcard-dns-2").inputs.name, "*.acme.dev");
    assert.ok(programLogicalNames(two).has("host-wildcard-dns-2"));
  });
});

describe("the route53 dns provider", () => {
  it("holds no credential of its own and writes nothing per name", async () => {
    const p = dnsProvider(aws);
    assert.equal(p.id, "route53");
    assert.deepEqual(p.preflightSecrets(aws), []);
    assert.deepEqual(
      p.programEnv(aws, () => "x"),
      {},
    );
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
    assert.deepEqual(fetched, []);
    assert.deepEqual(result.created, []);
    assert.equal(result.unchanged.length, 2);
    assert.ok(lines.join("\n").includes("wildcard"));
  });
});

describe("schema refusals", () => {
  const issues = (input: HostSpecInput) =>
    (HostSpecSchema.safeParse(input).error?.issues ?? []).map((i) => i.message);

  it("aws needs its block; route53 needs a hosted zone and the direct ingress", () => {
    assert.ok(
      issues(
        awsInput({
          machine: { provider: "aws", firewall: { web: true } },
          runtime: "compose",
          transport: { provider: "ssh" },
        }),
      )
        .join("\n")
        .includes("needs an `aws` block"),
    );
    assert.ok(
      issues(
        awsInput({ dns: { provider: "route53", zones: ["acme.example"] } }),
      )
        .join("\n")
        .includes("route53.hostedZoneId"),
    );
    assert.ok(
      issues(
        awsInput({
          ingress: { provider: "cloudflare-tunnel", accountId: "a" },
        }),
      )
        .join("\n")
        .includes("needs `ingress.provider: direct`"),
    );
  });

  it("the state bucket and the instance share one region; direct ingress needs the web ports open", () => {
    assert.ok(
      issues(
        awsInput({
          state: {
            backend: "s3",
            region: "us-east-1",
            bucket: "acme-state",
            app: "a",
          },
        }),
      )
        .join("\n")
        .includes("must be the instance's (eu-west-1)"),
    );
    assert.ok(
      issues(
        awsInput({
          machine: { provider: "aws", aws: { region: "eu-west-1" } },
          runtime: "compose",
          transport: { provider: "ssh" },
        }),
      )
        .join("\n")
        .includes("firewall.web"),
    );
  });
});
