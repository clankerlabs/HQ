import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import { fakeFetch, type Call } from "./helpers/fake-fetch.js";
import { freshSpec, TEST_SECRETS } from "./helpers/specs.js";
import { buildContext } from "../src/providers/context.js";
import { dnsProvider } from "../src/providers/dns/index.js";
import { podRecordName } from "../src/providers/dns/cloudflare.js";
import { RESOURCE_CLOUDFLARE_TOKEN } from "../src/providers/dns/resource-token.js";
import { reconcilePodProgram } from "../src/providers/dns/pod-program.js";
import type { Step } from "../src/host/dns-gate.js";
import type {
  Automation,
  OpenStackArgs,
  StackHandle,
} from "../src/host/engine.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";

/**
 * `dns.records: program` on the Cloudflare provider: each developer's names
 * are resources of that developer's own program, and a record the API way
 * left under a name is removed just before the program creates it. That is
 * how a live host moves: by provisioning, one developer at a time.
 */
const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
const spec = HostSpecSchema.parse({
  ...base,
  dns: { ...base.dns, records: "program" },
});
const TAG = "managed-by=factory/acme-hel1";
const TOKEN = TEST_SECRETS["cloudflareApiKey"]!;
const TARGET = {
  type: "CNAME" as const,
  content: "tid-1.cfargotunnel.com",
  proxied: true,
};
const A = "dev-alice.acme.example";
const B = "5000-dev-alice.acme.example";

const zones = (c: Call) =>
  c.url.includes("/zones?name=acme.example")
    ? { body: { success: true, result: [{ id: "zid", name: "acme.example" }] } }
    : undefined;
const listing = (records: Record<string, unknown[]>) => (c: Call) => {
  if (c.method !== "GET" || !c.url.includes("dns_records?name="))
    return undefined;
  const name = decodeURIComponent(c.url.split("dns_records?name=")[1]!);
  return { body: { success: true, result: records[name] ?? [] } };
};
const writes = (c: Call) =>
  c.method !== "GET"
    ? { body: { success: true, result: { id: "w" } } }
    : undefined;
const mutations = (calls: Call[]) =>
  calls
    .filter((c) => c.method !== "GET")
    .map((c) => `${c.method} ${c.url.split("/zones/")[1]}`);

function fakeAutomation(o: { held?: string[]; steps?: Step[] }) {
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
      resources: (o.held ?? []).map((n) => ({
        urn: `urn:pulumi:dev-alice::acme-hosts-pods::cloudflare:index/dnsRecord:DnsRecord::${n}`,
        type: "cloudflare:index/dnsRecord:DnsRecord",
      })),
    }),
  };
  const automation: Automation = {
    open: async (args) => {
      opened.push(args);
      return handle;
    },
  };
  return { automation, opened, ops };
}
const step = (op: string, name: string): Step => [
  op,
  "cloudflare:index/dnsRecord:DnsRecord",
  `urn:pulumi:dev-alice::acme-hosts-pods::cloudflare:index/dnsRecord:DnsRecord::${podRecordName(name)}`,
];

describe("the spec", () => {
  it("`dns.records` picks the way; the default is the tagged API writes", () => {
    expect(dnsProvider(freshSpec()).podRecords(freshSpec())).toBe("api");
    expect(dnsProvider(spec).podRecords(spec)).toBe("program");
    expect(
      HostSpecSchema.safeParse({
        ...base,
        ingress: { provider: "direct", tls: { email: "a@acme.example" } },
        compute: { ...base.compute, firewall: { web: true } },
        dns: {
          provider: "manual",
          zones: ["acme.example"],
          records: "program",
        },
      })
        .error?.issues.map((i) => i.message)
        .join("\n"),
    ).toContain("belongs to `dns.provider: cloudflare`");
  });
});

describe("the developer's program", () => {
  beforeAll(() => installMocks());

  it("declares one record per name: the ingress's target, this host's tag, never protected", async () => {
    const ctx = buildContext({
      spec,
      secrets: {},
      cloudInit: "",
      zoneIds: { "acme.example": "zid" },
    });
    const { run } = await runProgram(async () => {
      dnsProvider(spec).declarePodRecords!(ctx, {
        names: [A, B],
        zone: "acme.example",
        target: TARGET,
      });
      return {};
    });
    expect(run.resources.map((r) => r.name).sort()).toEqual([
      `dns-${B}`,
      `dns-${A}`,
    ]);
    const record = run.byName(`dns-${A}`);
    expect(record.type).toBe("cloudflare:index/dnsRecord:DnsRecord");
    expect(record.inputs).toEqual({
      zoneId: "zid",
      name: A,
      type: "CNAME",
      content: "tid-1.cfargotunnel.com",
      proxied: true,
      ttl: 1,
      comment: TAG,
    });
    expect(record.protect).toBe(false);
  });

  it("refuses to run without the zone's id", () => {
    const ctx = buildContext({ spec, secrets: {}, cloudInit: "", zoneIds: {} });
    expect(() =>
      dnsProvider(spec).declarePodRecords!(ctx, {
        names: [A],
        zone: "acme.example",
        target: TARGET,
      }),
    ).toThrow(/zone id for acme\.example/);
  });
});

describe("moving a developer from API-written records to their own program", () => {
  const request = (
    automation: Automation,
    fetch: ReturnType<typeof fakeFetch>["fetch"],
    desired: string[],
    remove: string[] = [],
  ) => ({
    spec,
    secrets: { ...TEST_SECRETS },
    fetch,
    log: () => {},
    project: "dev-alice",
    zone: "acme.example",
    desired,
    remove,
    target: desired.length ? TARGET : undefined,
    deps: {
      automation,
      env: { REPLICATOR_STATE_TOKEN: "state-token" },
      root: "/repo",
    },
  });
  const ours = (name: string, id: string) => ({
    id,
    name,
    type: "CNAME",
    content: "tid-1.cfargotunnel.com",
    proxied: true,
    comment: TAG,
  });

  it("first run: the API-written records under the names are deleted, then the program creates them", async () => {
    const a = fakeAutomation({ steps: [step("create", A), step("create", B)] });
    const { fetch, calls } = fakeFetch([
      zones,
      listing({ [A]: [ours(A, "rec-a")], [B]: [ours(B, "rec-b")] }),
      writes,
    ]);
    const order: string[] = [];
    const wrapped: Automation = {
      open: async (args) => {
        const h = await a.automation.open(args);
        return {
          ...h,
          up: async () => {
            order.push(`up after ${mutations(calls).length} deletes`);
            return h.up();
          },
        };
      },
    };
    const r = await reconcilePodProgram(request(wrapped, fetch, [A, B]));
    expect(mutations(calls).sort()).toEqual([
      "DELETE zid/dns_records/rec-a",
      "DELETE zid/dns_records/rec-b",
    ]);
    // The old records are gone BEFORE the apply that creates the new ones.
    expect(order).toEqual(["up after 2 deletes"]);
    expect(r.created.sort()).toEqual([B, A].sort());

    const open = a.opened[0]!;
    expect(open.stackName).toBe("acme-hosts-pods/dev-alice");
    expect(open.entry).toMatchObject({
      app: "acme-hosts-pods",
      stage: "dev-alice",
      home: "cloudflare",
      exportName: "orchestratorPodDns",
      providerKeys: ["cloudflare"],
      // The DNS token, for a provider of its own; nothing else of the host's.
      secrets: { [RESOURCE_CLOUDFLARE_TOKEN]: TOKEN },
    });
    expect(open.entry.input).toMatchObject({
      zone: "acme.example",
      names: [A, B],
      target: TARGET,
      zoneIds: { "acme.example": "zid" },
    });
    // The state home keeps its own token in the environment.
    expect(open.envVars["CLOUDFLARE_API_TOKEN"]).toBe("state-token");
    expect(JSON.stringify(open.entry.secrets)).not.toContain("PRIVATE KEY");
  });

  it("a record that is not this host's is left alone and named", async () => {
    const a = fakeAutomation({ steps: [step("create", A)] });
    const { fetch, calls } = fakeFetch([
      zones,
      listing({ [A]: [{ ...ours(A, "x"), comment: "someone else's" }] }),
      writes,
    ]);
    const lines: string[] = [];
    await reconcilePodProgram({
      ...request(a.automation, fetch, [A]),
      log: (l) => lines.push(l),
    });
    expect(mutations(calls)).toEqual([]);
    expect(lines.join("\n")).toContain("is not this host's record");
  });

  it("later runs: nothing to create means no API delete and no apply", async () => {
    const a = fakeAutomation({ held: [podRecordName(A)] });
    const { fetch, calls } = fakeFetch([zones, listing({}), writes]);
    const r = await reconcilePodProgram(request(a.automation, fetch, [A]));
    expect(a.ops).toEqual(["preview"]);
    expect(mutations(calls)).toEqual([]);
    expect(r.unchanged).toEqual([A]);
  });

  it("a departed name leaves by the apply; one the API way wrote is removed too", async () => {
    const a = fakeAutomation({
      held: [podRecordName(A), podRecordName(B)],
      steps: [step("delete", B)],
    });
    const gone = "old-dev-alice.acme.example";
    const { fetch, calls } = fakeFetch([
      zones,
      listing({ [gone]: [ours(gone, "rec-old")] }),
      writes,
    ]);
    const r = await reconcilePodProgram(
      request(a.automation, fetch, [A], [B, gone]),
    );
    expect(a.ops).toEqual(["preview", "up"]);
    expect(mutations(calls)).toEqual(["DELETE zid/dns_records/rec-old"]);
    expect(r.deleted).toEqual([B]);
  });

  it("a teardown removes the program's records, and an unmoved developer's API-written ones", async () => {
    const moved = fakeAutomation({ held: [podRecordName(A)] });
    const none = fakeFetch([zones, listing({}), writes]);
    const r = await reconcilePodProgram(
      request(moved.automation, none.fetch, [], [A]),
    );
    expect(moved.ops).toEqual(["destroy"]);
    expect(r.deleted).toEqual([A]);

    const unmoved = fakeAutomation({});
    const old = fakeFetch([
      zones,
      listing({ [A]: [ours(A, "rec-a")] }),
      writes,
    ]);
    const r2 = await reconcilePodProgram(
      request(unmoved.automation, old.fetch, [], [A]),
    );
    expect(unmoved.ops).toEqual([]);
    expect(mutations(old.calls)).toEqual(["DELETE zid/dns_records/rec-a"]);
    expect(r2.deleted).toEqual([A]);
  });
});
