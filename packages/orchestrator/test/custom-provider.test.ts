import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import * as pulumi from "@pulumi/pulumi";
import { resolve, runProgram } from "./helpers/pulumi-monitor.ts";
import type { HostProvider } from "../src/index.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import { freshSpec, REPO_ROOT, TEST_SECRETS } from "./helpers/specs.ts";
import { buildHostProgram } from "../src/host/program.ts";
import { buildContext } from "../src/providers/context.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { dnsProvider } from "../src/providers/dns/index.ts";
import {
  customContext,
  customModules,
  customResourceName,
  rememberSpecDir,
  resolveModule,
  specDirOf,
  usesCustomProvider,
} from "../src/providers/custom.ts";
import {
  podApp,
  reconcilePodProgram,
} from "../src/providers/dns/pod-program.ts";
import { RawResource } from "../src/providers/raw.ts";
import { assertStackOwned } from "../src/host/stack.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import {
  type Automation,
  type OpenStackArgs,
  type StackHandle,
} from "../src/host/deps.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import type { Step } from "../src/host/dns-gate.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import {
  publishContainerDns,
  removeContainerDns,
} from "../src/container/dns.ts";

/**
 * `dns.provider: custom`: a host whose names are declared by a module of the
 * owner's own (its machine is the engine's: `existing` here). Here the
 * module is an object in the test; the bundling
 * of a real file is exercised in `infra/custom-bundles.test.ts`, and the
 * whole path with the real binary by a test against a mock cloud.
 */
const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
const customInput = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
    ...base,
    providers: { examplecloud: "1.2.3" },
    machine: {
      provider: "existing",
      firewall: { ssh: true },
    },
    runtime: "compose",
    transport: {
      provider: "ssh",
      ssh: { address: "203.0.113.10", user: "admin" },
    },
    ingress: { provider: "direct", tls: { email: "ops@acme.example" } },
    dns: {
      provider: "custom",
      zones: ["acme.example"],
      custom: {
        module: "infra/host-provider.ts",
        records: "per-name",
        env: { EXAMPLEDNS_TOKEN: "secret:exampleDnsToken" },
        settings: { zoneId: "zone-1" },
      },
    },
    access: { provider: "none" },
    state: { backend: "file", app: "acme-hosts" },
    ...over,
  }) as HostSpecInput;
const spec = HostSpecSchema.parse(customInput());
const SECRETS = {
  ...TEST_SECRETS,
  exampleToken: "example-token-LEAK-CANARY",
  exampleDnsToken: "example-dns-token-LEAK-CANARY",
};

/** A provider module as an owner would write it, against a made-up DNS host. */
const seen: { dns?: unknown; pod?: unknown } = {};
const moduleUnderTest: HostProvider = {
  dns: {
    hostRecords(ctx, target) {
      seen.dns = ctx;
      new RawResource(
        "exampledns:index/record:Record",
        ctx.names.extra("apex"),
        {
          name: ctx.host.zones[0]!,
          value: target.serverIp as pulumi.Output<string>,
        },
        [],
      );
    },
    podRecords(ctx, pod) {
      seen.pod = pod;
      for (const name of pod.names)
        new RawResource(
          "exampledns:index/record:Record",
          ctx.names.extra(name),
          {
            name,
            value: pod.target.content,
            zone: ctx.settings.zoneId as string,
          },
          [],
        );
    },
  },
};

describe("the schema", () => {
  const issues = (input: HostSpecInput) =>
    (HostSpecSchema.safeParse(input).error?.issues ?? []).map((i) => i.message);

  it("accepts a custom DNS provider with its packages, and defaults the rest", () => {
    assertParts(spec.dns.custom, {
      module: "infra/host-provider.ts",
      records: "per-name",
    });
    assert.equal(spec.transport.ssh?.user, "admin");
    const plain = HostSpecSchema.parse(
      customInput({
        dns: {
          provider: "custom",
          zones: ["acme.example"],
          custom: { module: "infra/dns.ts" },
        },
      }),
    );
    assert.deepEqual(plain.dns.custom, {
      module: "infra/dns.ts",
      records: "wildcard",
      env: {},
      settings: {},
    });
  });

  it("refuses a custom DNS provider without its block, a loose version, stray packages, and `machine.provider: custom`", () => {
    const noBlock = customInput();
    delete (noBlock.dns as { custom?: unknown }).custom;
    assert.ok(issues(noBlock).join("\n").includes("needs a `custom` block"));
    assert.ok(
      issues(customInput({ providers: { examplecloud: "^1.2.0" } }))
        .join("\n")
        .includes("an exact version"),
    );
    assert.ok(
      issues({
        ...base,
        providers: { examplecloud: "1.2.3" },
      } as HostSpecInput)
        .join("\n")
        .includes("this host has none"),
    );
    assert.ok(
      issues(
        customInput({
          dns: {
            provider: "custom",
            zones: ["acme.example"],
            custom: { module: "infra/provider.yaml" },
          },
        }),
      )
        .join("\n")
        .includes("a TypeScript or JavaScript file"),
    );
    // The machine module is gone, and the message says where it went.
    assert.ok(
      issues(
        customInput({
          machine: {
            provider: "custom",
            firewall: { ssh: true },
          },
        }),
      )
        .join("\n")
        .includes("exec"),
    );
  });
});

describe("the provider seams", () => {
  it("dns: its own packages and its credentials from the store; the machine is the engine's", () => {
    assert.equal(machineProvider(spec).id, "existing");
    const names = requiredSecrets(spec).map((s) => s.name);
    assert.ok(names.includes("exampleDnsToken"));
    for (const foreign of ["hetznerToken", "cloudflareApiKey"])
      assert.ok(!names.includes(foreign), foreign);
  });

  it("dns: per-name records are a program's; a wildcard module writes nothing per developer", async () => {
    assert.equal(dnsProvider(spec).podRecords(spec), "program");
    const wildcard = HostSpecSchema.parse(
      customInput({
        dns: {
          provider: "custom",
          zones: ["acme.example"],
          custom: { module: "infra/host-provider.ts" },
        },
      }),
    );
    assert.equal(dnsProvider(wildcard).podRecords(wildcard), "none");
    const lines: string[] = [];
    const r = await dnsProvider(wildcard).reconcile({
      spec: wildcard,
      secrets: {},
      fetch: (() => {
        throw new Error("no network call is expected");
      }) as never,
      log: (l) => lines.push(l),
      zone: "acme.example",
      desired: ["dev-alice.acme.example"],
      remove: [],
      target: { type: "A", content: "203.0.113.5", proxied: false },
    });
    assert.deepEqual(r.unchanged, ["dev-alice.acme.example"]);
    assert.ok(lines.join("\n").includes("your provider module"));
    // The engine's own providers keep their ways.
    assert.equal(dnsProvider(freshSpec()).podRecords(freshSpec()), "api");
  });

  it("names: the standard ones, and `custom-…` for the rest", () => {
    assert.equal(
      customResourceName("dev-alice.acme.example"),
      "custom-dev-alice.acme.example",
    );
    assert.equal(customResourceName("Data Volume #1"), "custom-data-volume-1");
    assert.throws(() => customResourceName("  "), { message: /empty/ });
  });

  it("a module path is relative to the spec's own folder", () => {
    assert.equal(usesCustomProvider(spec), true);
    assert.equal(usesCustomProvider(freshSpec()), false);
    assert.deepEqual(customModules(spec), { dns: "infra/host-provider.ts" });
    assert.equal(
      resolveModule("infra/p.ts", "/repo/hosts"),
      "/repo/hosts/infra/p.ts",
    );
    assert.equal(resolveModule("/abs/p.ts", "/repo/hosts"), "/abs/p.ts");
    assert.equal(specDirOf(spec, "/root"), "/root/hosts");
    rememberSpecDir(spec, "/somewhere/else");
    assert.equal(specDirOf(spec, "/root"), "/somewhere/else");
    // A spec read from a file remembers where, without carrying the path.
    const example = loadHostSpec(
      path.join(REPO_ROOT, "examples", ".hq", "hosts", "custom.yml"),
      REPO_ROOT,
    );
    assert.equal(
      specDirOf(example, "/root"),
      path.join(REPO_ROOT, "examples", ".hq", "hosts"),
    );
    assert.ok(!JSON.stringify(example).includes(REPO_ROOT));
    assert.equal(
      fs.existsSync(
        resolveModule(customModules(example).dns!, specDirOf(example, "/root")),
      ),
      true,
    );
  });
});

describe("the host program with a module of the owner's", () => {
  before(() => installMocks());

  it("runs the module's records, hands it a small context, and takes the machine's address", async () => {
    const { run, outputs } = await runProgram(
      buildHostProgram({
        spec,
        secrets: SECRETS,
        custom: { dns: moduleUnderTest },
      }),
    );
    assert.deepEqual(run.resources.map((r) => `${r.name} ${r.type}`).sort(), [
      "custom-apex exampledns:index/record:Record",
    ]);
    assert.equal(run.byName("custom-apex").inputs.value, "203.0.113.10");
    assert.deepEqual(Object.keys(outputs).sort(), [
      "hostSpec",
      "serverIp",
      "tailscaleHostname",
      "tunnelId",
    ]);
    await resolve(outputs.hostSpec);

    const ctx = seen.dns as ReturnType<typeof customContext>;
    assert.deepEqual(Object.keys(ctx).sort(), [
      "host",
      "names",
      "secret",
      "settings",
    ]);
    assert.deepEqual(ctx.host, {
      id: "acme-hel1",
      namePrefix: "acme-dev",
      zones: ["acme.example"],
    });
    assert.deepEqual(ctx.settings, { zoneId: "zone-1" });
    // Only what its own block names, by name.
    assert.equal(ctx.secret("exampleDnsToken"), SECRETS.exampleDnsToken);
    assert.throws(() => ctx.secret("exampleToken"), {
      message: /dns\.custom\.env/,
    });
    assert.throws(() => ctx.secret("hostSshPrivateKey"), {
      message: /not available/,
    });
  });

  it("a missing module, or one without `declare`, is named", async () => {
    await assert.rejects(
      runProgram(buildHostProgram({ spec, secrets: SECRETS })),
      { message: /dns provider module was not loaded/ },
    );
  });

  it("the ownership check knows a custom module's names, for a custom spec only", () => {
    const state = {
      resources: [
        {
          urn: "urn:pulumi:s::a::pulumi:pulumi:Stack::a-s",
          type: "pulumi:pulumi:Stack",
        },
        {
          urn: "urn:pulumi:s::a::examplecloud:index/server:Server::host",
          type: "examplecloud:index/server:Server",
        },
        {
          urn: "urn:pulumi:s::a::examplecloud:index/volume:Volume::custom-data-volume",
          type: "examplecloud:index/volume:Volume",
        },
      ],
    };
    assert.doesNotThrow(() => assertStackOwned(spec, "a/s", state));
    assert.throws(() => assertStackOwned(freshSpec(), "a/s", state), {
      message: /custom-data-volume/,
    });
    assert.throws(
      () =>
        assertStackOwned(spec, "a/s", {
          resources: [
            { urn: "urn:pulumi:s::a::x:y:Z::someone-elses", type: "x:y:Z" },
          ],
        }),
      { message: /someone-elses/ },
    );
  });

  it("the per-developer program declares exactly the names held now", async () => {
    const ctx = buildContext({
      spec,
      secrets: { exampleDnsToken: SECRETS.exampleDnsToken },
      cloudInit: "",
      zoneIds: {},
      custom: { dns: moduleUnderTest },
    });
    const { run } = await runProgram(async () => {
      dnsProvider(spec).declarePodRecords!(ctx, {
        names: ["dev-alice.acme.example", "5000-dev-alice.acme.example"],
        zone: "acme.example",
        target: { type: "A", content: "203.0.113.5", proxied: false },
      });
      return {};
    });
    assert.deepEqual(run.resources.map((r) => r.name).sort(), [
      "custom-5000-dev-alice.acme.example",
      "custom-dev-alice.acme.example",
    ]);
    assert.deepEqual(run.byName("custom-dev-alice.acme.example").inputs, {
      name: "dev-alice.acme.example",
      value: "203.0.113.5",
      zone: "zone-1",
    });
  });
});

/** A scripted stack: what a developer's program holds, and what the next plan would do. */
function fakeAutomation(o: {
  held?: string[];
  steps?: Step[];
}): Automation & { opened: OpenStackArgs[]; ops: string[] } {
  const opened: OpenStackArgs[] = [];
  const ops: string[] = [];
  const handle: StackHandle = {
    preview: async () => {
      ops.push("preview");
      return { steps: o.steps ?? [], summary: {} };
    },
    up: async () => {
      ops.push("up");
      return {};
    },
    destroy: async () => {
      ops.push("destroy");
      return { steps: [] };
    },
    outputs: async () => ({}),
    export: async () => ({
      resources: [
        {
          urn: "urn:pulumi:dev-alice::acme-hosts-pods::pulumi:pulumi:Stack::x",
          type: "pulumi:pulumi:Stack",
        },
        ...(o.held ?? []).map((n) => ({
          urn: `urn:pulumi:dev-alice::acme-hosts-pods::exampledns:index/record:Record::${n}`,
          type: "exampledns:index/record:Record",
        })),
      ],
    }),
  };
  return {
    opened,
    ops,
    open: async (args) => {
      opened.push(args);
      return handle;
    },
  };
}

const rec = (op: string, name: string): Step => [
  op,
  "exampledns:index/record:Record",
  `urn:pulumi:dev-alice::acme-hosts-pods::exampledns:index/record:Record::custom-${name}`,
];
const TARGET = { type: "A" as const, content: "203.0.113.5", proxied: false };

describe("one developer's names through their own program", () => {
  const request = (automation: Automation, desired: string[]) => ({
    spec,
    secrets: SECRETS,
    log: () => {},
    fetch: (() => {
      throw new Error("no vendor API call is expected");
    }) as never,
    project: "dev-alice",
    zone: "acme.example",
    desired,
    remove: [],
    target: desired.length ? TARGET : undefined,
    deps: { automation, env: {}, root: "/repo" },
  });

  it("opens the developer's OWN stage with the module, its packages and only the DNS block's secrets", async () => {
    const a = fakeAutomation({
      steps: [rec("create", "dev-alice.acme.example")],
    });
    rememberSpecDir(spec, "/repo/hosts");
    const r = await reconcilePodProgram(request(a, ["dev-alice.acme.example"]));
    assert.equal(podApp("acme-hosts"), "acme-hosts-pods");
    const open = a.opened[0]!;
    assertParts(open.entry, {
      app: "acme-hosts-pods",
      stage: "dev-alice",
      exportName: "orchestratorPodDns",
      providers: { examplecloud: "1.2.3" },
      bundles: { dns: "/repo/hosts/infra/host-provider.ts" },
      secrets: { exampleDnsToken: SECRETS.exampleDnsToken },
    });
    assert.match(open.entry.module, /pod-dns-entry\.ts$/);
    assertParts(open.envVars, {
      EXAMPLEDNS_TOKEN: SECRETS.exampleDnsToken,
    });
    // Not the host's store: the machine token and the host key stay out.
    assert.ok(!JSON.stringify(open).includes(SECRETS.exampleToken));
    assert.ok(!JSON.stringify(open).includes("PRIVATE KEY"));
    assert.deepEqual(a.ops, ["preview", "up"]);
    assert.deepEqual(r.created, ["dev-alice.acme.example"]);
  });

  it("reports what changed by name: created, replaced, removed, unchanged; nothing to do applies nothing", async () => {
    const a = fakeAutomation({
      held: ["custom-old.acme.example", "custom-dev-alice.acme.example"],
      steps: [
        rec("create", "5000-dev-alice.acme.example"),
        rec("update", "8081-dev-alice.acme.example"),
        rec("delete", "old.acme.example"),
      ],
    });
    const r = await reconcilePodProgram(
      request(a, [
        "dev-alice.acme.example",
        "5000-dev-alice.acme.example",
        "8081-dev-alice.acme.example",
      ]),
    );
    assertParts(r, {
      created: ["5000-dev-alice.acme.example"],
      updated: ["8081-dev-alice.acme.example"],
      deleted: ["old.acme.example"],
      unchanged: ["dev-alice.acme.example"],
    });
    assert.equal(r.created.length, 1);
    assert.equal(r.updated.length, 1);
    assert.equal(r.deleted.length, 1);
    assert.equal(r.unchanged.length, 1);

    const quiet = fakeAutomation({ held: ["custom-dev-alice.acme.example"] });
    const same = await reconcilePodProgram(
      request(quiet, ["dev-alice.acme.example"]),
    );
    assert.deepEqual(quiet.ops, ["preview"]);
    assert.deepEqual(same.unchanged, ["dev-alice.acme.example"]);
  });

  it("a teardown removes the developer's records, and touches nothing when there are none", async () => {
    const a = fakeAutomation({
      held: [
        "custom-dev-alice.acme.example",
        "custom-5000-dev-alice.acme.example",
      ],
    });
    const r = await reconcilePodProgram(request(a, []));
    assert.deepEqual(a.ops, ["destroy"]);
    assert.deepEqual(r.deleted.sort(), [
      "5000-dev-alice.acme.example",
      "dev-alice.acme.example",
    ]);
    const empty = fakeAutomation({});
    await reconcilePodProgram(request(empty, []));
    assert.deepEqual(empty.ops, []);
  });

  it("publish and remove route a per-name provider to the program, and say what is missing", async () => {
    const a = fakeAutomation({
      steps: [rec("create", "dev-alice.acme.example")],
    });
    const common = {
      spec,
      secrets: SECRETS,
      fetch: (() => {
        throw new Error("no vendor API call is expected");
      }) as never,
      log: () => {},
    };
    const published = await publishContainerDns({
      ...common,
      pod: {
        project: "dev-alice",
        zone: "acme.example",
        hostnames: ["dev-alice.acme.example"],
      },
      tunnelId: undefined,
      serverIp: "203.0.113.5",
      deps: { automation: a, env: {}, root: "/repo" },
    });
    assert.deepEqual(published?.created, ["dev-alice.acme.example"]);
    assert.deepEqual(
      (a.opened[0]!.entry.input as { target: unknown }).target,
      TARGET,
    );

    const b = fakeAutomation({ held: ["custom-dev-alice.acme.example"] });
    await removeContainerDns({
      ...common,
      pod: {
        project: "dev-alice",
        zone: "acme.example",
        hostnames: ["dev-alice.acme.example"],
      },
      deps: { automation: b, env: {}, root: "/repo" },
    });
    assert.deepEqual(b.ops, ["destroy"]);

    await assert.rejects(
      publishContainerDns({
        ...common,
        pod: { zone: "acme.example", hostnames: ["dev-alice.acme.example"] },
        tunnelId: undefined,
        serverIp: "203.0.113.5",
      }),
      { message: /program of their own/ },
    );
  });
});
