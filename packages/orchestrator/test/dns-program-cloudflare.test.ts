import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import {
  fakeFetch,
  type Call,
  writes,
  mutations,
} from "./helpers/fake-fetch.ts";
import { freshSpec, TEST_SECRETS } from "./helpers/specs.ts";
import { buildContext } from "../src/providers/context.ts";
import { dnsProvider } from "../src/providers/dns/index.ts";
import { podRecordName } from "../src/providers/dns/cloudflare.ts";
import { reconcilePodProgram } from "../src/providers/dns/pod-program.ts";
import type { Step } from "../src/host/dns-gate.ts";
import type {
  Automation,
  OpenStackArgs,
  StackHandle,
} from "../src/host/deps.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";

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
    assert.equal(dnsProvider(freshSpec()).podRecords(freshSpec()), "api");
    assert.equal(dnsProvider(spec).podRecords(spec), "program");
    assert.ok(
      HostSpecSchema.safeParse({
        ...base,
        ingress: { provider: "direct", tls: { email: "a@acme.example" } },
        machine: { ...base.machine, firewall: { web: true } },
        dns: {
          provider: "manual",
          zones: ["acme.example"],
          records: "program",
        },
      })
        .error?.issues.map((i) => i.message)
        .join("\n")
        ?.includes("belongs to `dns.provider: cloudflare`"),
    );
  });
});

describe("the developer's program", () => {
  before(() => installMocks());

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
    assert.deepEqual(run.resources.map((r) => r.name).sort(), [
      `dns-${B}`,
      `dns-${A}`,
    ]);
    const record = run.byName(`dns-${A}`);
    assert.equal(record.type, "cloudflare:index/dnsRecord:DnsRecord");
    assert.deepEqual(record.inputs, {
      zoneId: "zid",
      name: A,
      type: "CNAME",
      content: "tid-1.cfargotunnel.com",
      proxied: true,
      ttl: 1,
      comment: TAG,
    });
    assert.equal(record.protect, false);
  });

  it("refuses to run without the zone's id", () => {
    const ctx = buildContext({ spec, secrets: {}, cloudInit: "", zoneIds: {} });
    assert.throws(
      () =>
        dnsProvider(spec).declarePodRecords!(ctx, {
          names: [A],
          zone: "acme.example",
          target: TARGET,
        }),
      { message: /zone id for acme\.example/ },
    );
  });
});

describe("a developer's names in a program of their own", () => {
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

  it("later runs: nothing to create means no API delete and no apply", async () => {
    const a = fakeAutomation({ held: [podRecordName(A)] });
    const { fetch, calls } = fakeFetch([zones, listing({}), writes]);
    const r = await reconcilePodProgram(request(a.automation, fetch, [A]));
    assert.deepEqual(a.ops, ["preview"]);
    assert.deepEqual(mutations(calls), []);
    assert.deepEqual(r.unchanged, [A]);
  });

  it("a departed name leaves by the apply", async () => {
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
    assert.deepEqual(a.ops, ["preview", "up"]);
    assert.deepEqual(mutations(calls), []);
    assert.deepEqual(r.deleted, [B]);
  });

  it("a teardown removes the program's records", async () => {
    const moved = fakeAutomation({ held: [podRecordName(A)] });
    const none = fakeFetch([zones, listing({}), writes]);
    const r = await reconcilePodProgram(
      request(moved.automation, none.fetch, [], [A]),
    );
    assert.deepEqual(moved.ops, ["destroy"]);
    assert.deepEqual(r.deleted, [A]);
  });
});
