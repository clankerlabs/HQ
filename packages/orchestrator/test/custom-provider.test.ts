import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type { HostProvider } from "../src/index.js";
import {
  installMocks,
  resolve,
  runProgram,
} from "./helpers/host-pulumi-mock.js";
import { freshSpec, REPO_ROOT, TEST_SECRETS } from "./helpers/specs.js";
import { buildHostProgram } from "../src/program.js";
import { buildContext } from "../src/providers/context.js";
import { computeProvider } from "../src/providers/compute/index.js";
import { dnsProvider } from "../src/providers/dns/index.js";
import {
  customContext,
  customModules,
  customResourceName,
  rememberSpecDir,
  resolveModule,
  specDirOf,
  usesCustomProvider,
} from "../src/providers/custom.js";
import { hostProviderKeys } from "../src/providers/packages.js";
import {
  podApp,
  reconcilePodProgram,
} from "../src/providers/dns/pod-program.js";
import { RawResource } from "../src/providers/raw.js";
import {
  assertStackOwned,
  loadHostSpec,
  type Automation,
  type OpenStackArgs,
  type StackHandle,
} from "../src/host/engine.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import type { Step } from "../src/host/dns-gate.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import {
  publishContainerDns,
  removeContainerDns,
} from "../src/container/dns.js";

/**
 * `provider: custom`: a host whose server and names are declared by a module
 * of the owner's own. Here the module is an object in the test; the bundling
 * of a real file is exercised in `infra/custom-bundles.test.ts`, and the
 * whole path with the real binary by a test against a mock cloud.
 */
const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
const customInput = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
    ...base,
    providers: { examplecloud: "1.2.3" },
    compute: {
      provider: "custom",
      custom: {
        module: "infra/host-provider.ts",
        sshUser: "admin",
        env: { EXAMPLECLOUD_TOKEN: "secret:exampleToken" },
        settings: { size: "medium", region: "north" },
      },
      firewall: { ssh: true, web: true },
      sshKeyFrom: base.compute.sshKeyFrom,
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
    access: { provider: "ssh-direct" },
    state: {
      provider: "orchestrator",
      orchestrator: { backend: "local", app: "acme-hosts" },
    },
    ...over,
  }) as HostSpecInput;
const spec = HostSpecSchema.parse(customInput());
const SECRETS = {
  ...TEST_SECRETS,
  exampleToken: "example-token-LEAK-CANARY",
  exampleDnsToken: "example-dns-token-LEAK-CANARY",
};

/** A provider module as an owner would write it, against a made-up cloud. */
const seen: { compute?: unknown; pod?: unknown } = {};
const moduleUnderTest: HostProvider = {
  compute: {
    declare(ctx) {
      seen.compute = ctx;
      const server = new RawResource(
        "examplecloud:index/server:Server",
        ctx.names.server,
        {
          name: ctx.cloudNames.server,
          size: ctx.settings.size as string,
          userData: ctx.firstBoot,
          publicKey: ctx.publicKey,
          openPorts: ctx.firewall.map((r) => `${r.protocol}/${r.port ?? ""}`),
        },
        ["ipv4Address"],
      );
      new RawResource(
        "examplecloud:index/volume:Volume",
        ctx.names.extra("data volume"),
        { serverId: server.id },
        [],
      );
      return { serverIp: server.out("ipv4Address") };
    },
  },
  dns: {
    hostRecords(ctx, target) {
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

  it("accepts a custom compute and DNS provider with their packages, and defaults the rest", () => {
    expect(spec.compute.custom).toMatchObject({
      module: "infra/host-provider.ts",
      sshUser: "admin",
    });
    expect(spec.dns.custom?.records).toBe("per-name");
    const plain = HostSpecSchema.parse(
      customInput({
        dns: {
          provider: "custom",
          zones: ["acme.example"],
          custom: { module: "infra/dns.ts" },
        },
      }),
    );
    expect(plain.dns.custom).toEqual({
      module: "infra/dns.ts",
      records: "wildcard",
      env: {},
      settings: {},
    });
  });

  it("refuses a custom provider without its block, a block without the provider, a loose version and stray packages", () => {
    const noBlock = customInput();
    delete (noBlock.compute as { custom?: unknown }).custom;
    expect(issues(noBlock).join("\n")).toContain("needs a `custom` block");
    expect(
      issues({
        ...base,
        compute: { ...base.compute, custom: { module: "x.ts" } },
      } as HostSpecInput).join("\n"),
    ).toContain("belongs to `compute.provider: custom`");
    expect(
      issues(customInput({ providers: { examplecloud: "^1.2.0" } })).join("\n"),
    ).toContain("an exact version");
    expect(
      issues({
        ...base,
        providers: { examplecloud: "1.2.3" },
      } as HostSpecInput).join("\n"),
    ).toContain("this host has none");
    expect(
      issues(
        customInput({
          compute: {
            provider: "custom",
            custom: { module: "infra/provider.yaml" },
            firewall: { ssh: true, web: true },
            sshKeyFrom: base.compute.sshKeyFrom,
          },
        }),
      ).join("\n"),
    ).toContain("a TypeScript or JavaScript file");
  });
});

describe("the provider seams", () => {
  it("compute: the spec's login, its own packages, its credentials from the store", () => {
    const p = computeProvider(spec);
    expect(p.id).toBe("custom");
    expect(p.createsServer).toBe(true);
    expect(p.sshUser(spec)).toBe("admin");
    expect(p.providerKeys(spec)).toEqual(["examplecloud"]);
    expect(hostProviderKeys(spec)).toEqual(["examplecloud"]);
    expect(p.credentialEnv(spec, (ref) => `v(${ref})`)).toEqual({
      EXAMPLECLOUD_TOKEN: "v(secret:exampleToken)",
    });
    const names = requiredSecrets(spec).map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining(["exampleToken", "exampleDnsToken"]),
    );
    expect(names).not.toEqual(
      expect.arrayContaining(["hetznerToken", "cloudflareApiKey"]),
    );
  });

  it("dns: per-name records are a program's; a wildcard module writes nothing per developer", async () => {
    expect(dnsProvider(spec).podRecords(spec)).toBe("program");
    const wildcard = HostSpecSchema.parse(
      customInput({
        dns: {
          provider: "custom",
          zones: ["acme.example"],
          custom: { module: "infra/host-provider.ts" },
        },
      }),
    );
    expect(dnsProvider(wildcard).podRecords(wildcard)).toBe("none");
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
    expect(r.unchanged).toEqual(["dev-alice.acme.example"]);
    expect(lines.join("\n")).toContain("your provider module");
    // The engine's own providers keep their ways.
    expect(dnsProvider(freshSpec()).podRecords(freshSpec())).toBe("api");
  });

  it("names: the standard ones, and `custom-…` for the rest", () => {
    expect(customResourceName("dev-alice.acme.example")).toBe(
      "custom-dev-alice.acme.example",
    );
    expect(customResourceName("Data Volume #1")).toBe("custom-data-volume-1");
    expect(() => customResourceName("  ")).toThrow(/empty/);
  });

  it("a module path is relative to the spec's own folder", () => {
    expect(usesCustomProvider(spec)).toBe(true);
    expect(usesCustomProvider(freshSpec())).toBe(false);
    expect(customModules(spec)).toEqual({
      compute: "infra/host-provider.ts",
      dns: "infra/host-provider.ts",
    });
    expect(resolveModule("infra/p.ts", "/repo/hosts")).toBe(
      "/repo/hosts/infra/p.ts",
    );
    expect(resolveModule("/abs/p.ts", "/repo/hosts")).toBe("/abs/p.ts");
    expect(specDirOf(spec, "/root")).toBe("/root/hosts");
    rememberSpecDir(spec, "/somewhere/else");
    expect(specDirOf(spec, "/root")).toBe("/somewhere/else");
    // A spec read from a file remembers where, without carrying the path.
    const example = loadHostSpec(
      path.join(REPO_ROOT, "examples", ".hq", "hosts", "custom.yml"),
      REPO_ROOT,
    );
    expect(specDirOf(example, "/root")).toBe(
      path.join(REPO_ROOT, "examples", ".hq", "hosts"),
    );
    expect(JSON.stringify(example)).not.toContain(REPO_ROOT);
    expect(
      fs.existsSync(
        resolveModule(
          customModules(example).compute!,
          specDirOf(example, "/root"),
        ),
      ),
    ).toBe(true);
  });
});

describe("the host program with a module of the owner's", () => {
  beforeAll(() => installMocks());

  it("runs the module's resources, hands it a small context, and takes its address", async () => {
    const { run, outputs } = await runProgram(
      buildHostProgram({
        spec,
        secrets: SECRETS,
        custom: { compute: moduleUnderTest, dns: moduleUnderTest },
      }),
    );
    expect(run.resources.map((r) => `${r.name} ${r.type}`).sort()).toEqual([
      "custom-apex exampledns:index/record:Record",
      "custom-data-volume examplecloud:index/volume:Volume",
      "host examplecloud:index/server:Server",
    ]);
    const server = run.byName("host").inputs;
    expect(server.name).toBe("acme-dev");
    expect(server.size).toBe("medium");
    expect(server.publicKey).toBe(TEST_SECRETS["hostSshPublicKey"]);
    expect(String(server.userData)).toContain("first-boot");
    expect(server.openPorts).toEqual(
      expect.arrayContaining(["tcp/22", "tcp/80", "tcp/443", "icmp/"]),
    );
    // No serverIp from the mock for a made-up type: the output is still the module's.
    expect(Object.keys(outputs).sort()).toEqual([
      "hostSpec",
      "serverIp",
      "tailscaleHostname",
      "tunnelId",
    ]);
    await resolve(outputs.hostSpec);

    const ctx = seen.compute as ReturnType<typeof customContext>;
    expect(Object.keys(ctx).sort()).toEqual([
      "cloudNames",
      "firewall",
      "firstBoot",
      "host",
      "names",
      "publicKey",
      "secret",
      "settings",
    ]);
    expect(ctx.host).toEqual({
      id: "acme-hel1",
      namePrefix: "acme-dev",
      zones: ["acme.example"],
    });
    expect(ctx.settings).toEqual({ size: "medium", region: "north" });
    // Only what its own block names, by name.
    expect(ctx.secret("exampleToken")).toBe(SECRETS.exampleToken);
    expect(() => ctx.secret("exampleDnsToken")).toThrow(/compute\.custom\.env/);
    expect(() => ctx.secret("hostSshPrivateKey")).toThrow(/not available/);
  });

  it("a missing module, or one without `declare`, is named", async () => {
    await expect(
      runProgram(buildHostProgram({ spec, secrets: SECRETS })),
    ).rejects.toThrow(/compute provider module was not loaded/);
    await expect(
      runProgram(
        buildHostProgram({
          spec,
          secrets: SECRETS,
          custom: { compute: { dns: {} }, dns: moduleUnderTest },
        }),
      ),
    ).rejects.toThrow(/exports no `compute\.declare`/);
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
    expect(() => assertStackOwned(spec, "a/s", state)).not.toThrow();
    expect(() => assertStackOwned(freshSpec(), "a/s", state)).toThrow(
      /custom-data-volume/,
    );
    expect(() =>
      assertStackOwned(spec, "a/s", {
        resources: [
          { urn: "urn:pulumi:s::a::x:y:Z::someone-elses", type: "x:y:Z" },
        ],
      }),
    ).toThrow(/someone-elses/);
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
    expect(run.resources.map((r) => r.name).sort()).toEqual([
      "custom-5000-dev-alice.acme.example",
      "custom-dev-alice.acme.example",
    ]);
    expect(run.byName("custom-dev-alice.acme.example").inputs).toEqual({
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
    hostConfig: async () => undefined,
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
    expect(podApp("acme-hosts")).toBe("acme-hosts-pods");
    const open = a.opened[0]!;
    expect(open.stackName).toBe("acme-hosts-pods/dev-alice");
    expect(open.entry).toMatchObject({
      app: "acme-hosts-pods",
      stage: "dev-alice",
      home: "local",
      exportName: "orchestratorPodDns",
      providerKeys: ["examplecloud"],
      extraProviders: { examplecloud: "1.2.3" },
      bundles: { dns: "/repo/hosts/infra/host-provider.ts" },
      secrets: { exampleDnsToken: SECRETS.exampleDnsToken },
    });
    expect(open.entry.module).toMatch(/pod-dns-entry\.ts$/);
    expect(open.envVars).toMatchObject({
      EXAMPLEDNS_TOKEN: SECRETS.exampleDnsToken,
    });
    // Not the host's store: the compute token and the host key stay out.
    expect(JSON.stringify(open)).not.toContain(SECRETS.exampleToken);
    expect(JSON.stringify(open)).not.toContain("PRIVATE KEY");
    expect(a.ops).toEqual(["preview", "up"]);
    expect(r.created).toEqual(["dev-alice.acme.example"]);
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
    expect(r).toMatchObject({
      created: ["5000-dev-alice.acme.example"],
      updated: ["8081-dev-alice.acme.example"],
      deleted: ["old.acme.example"],
      unchanged: ["dev-alice.acme.example"],
    });

    const quiet = fakeAutomation({ held: ["custom-dev-alice.acme.example"] });
    const same = await reconcilePodProgram(
      request(quiet, ["dev-alice.acme.example"]),
    );
    expect(quiet.ops).toEqual(["preview"]);
    expect(same.unchanged).toEqual(["dev-alice.acme.example"]);
  });

  it("a teardown removes the developer's records, and touches nothing when there are none", async () => {
    const a = fakeAutomation({
      held: [
        "custom-dev-alice.acme.example",
        "custom-5000-dev-alice.acme.example",
      ],
    });
    const r = await reconcilePodProgram(request(a, []));
    expect(a.ops).toEqual(["destroy"]);
    expect(r.deleted.sort()).toEqual([
      "5000-dev-alice.acme.example",
      "dev-alice.acme.example",
    ]);
    const empty = fakeAutomation({});
    await reconcilePodProgram(request(empty, []));
    expect(empty.ops).toEqual([]);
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
    expect(published?.created).toEqual(["dev-alice.acme.example"]);
    expect((a.opened[0]!.entry.input as { target: unknown }).target).toEqual(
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
    expect(b.ops).toEqual(["destroy"]);

    await expect(
      publishContainerDns({
        ...common,
        pod: { zone: "acme.example", hostnames: ["dev-alice.acme.example"] },
        tunnelId: undefined,
        serverIp: "203.0.113.5",
      }),
    ).rejects.toThrow(/program of their own/);
  });
});
