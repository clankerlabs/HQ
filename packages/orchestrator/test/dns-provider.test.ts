import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dnsProvider } from "../src/providers/dns/index.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import {
  publishContainerDns,
  removeContainerDns,
} from "../src/container/dns.ts";
import { planContainer } from "../src/plan/plan.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { freshSpec } from "./helpers/specs.ts";
import { CONTAINER_SECRETS, loadInput } from "./container/helpers.ts";

/**
 * The DNS seam's contract, per provider. The program, the preflight, the
 * engine's zone resolution and the container publish/remove ask these
 * questions and nothing else.
 */
describe("dnsProvider", () => {
  const cf = freshSpec();
  const manual = HostSpecSchema.parse({
    ...JSON.parse(JSON.stringify(cf)),
    dns: { provider: "manual", zones: cf.dns.zones },
  });

  it("selects the provider the spec names", () => {
    assert.equal(dnsProvider(cf).id, "cloudflare");
    assert.equal(dnsProvider(manual).id, "manual");
  });

  it("cloudflare: its token is required, joins the program's one-token check only when the program writes DNS or buckets, and resolves the gateway's zone", async () => {
    const p = dnsProvider(cf);
    const got = p.preflightSecrets(cf);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0]!, { ref: cf.dns.tokenFrom, why: got[0]!.why });
    assert.ok(got[0]!.why.includes("records"), got[0]!.why);
    const get = (ref: string) => `v(${ref})`;
    assert.deepEqual(
      p.programEnv(cf, get),
      cf.gateway || cf.resources.r2.length
        ? { CLOUDFLARE_API_TOKEN: `v(${cf.dns.tokenFrom})` }
        : {},
    );
    const withGateway = freshSpec({
      gateway: { host: `api.${cf.dns.zones[0]}`, imageTag: "v1.0.0" },
    } as never);
    assert.deepEqual(p.programEnv(withGateway, get), {
      CLOUDFLARE_API_TOKEN: `v(${withGateway.dns.tokenFrom})`,
    });
    const { fetch, calls } = fakeFetch([
      () => ({
        body: {
          success: true,
          result: [{ id: "zone-7", name: withGateway.dns.zones[0] }],
        },
      }),
    ]);
    const zones = await p.resolveZones(
      withGateway,
      { [withGateway.dns.tokenFrom.replace(/^secret:/, "")]: "tok" },
      fetch,
    );
    assert.deepEqual(zones, { [withGateway.dns.zones[0]!]: "zone-7" });
    assert.equal(calls.length, 1);
  });

  it("manual: no credential, no zone lookup, no program record — and the host's required secrets lose the DNS token", async () => {
    const p = dnsProvider(manual);
    assert.deepEqual(p.preflightSecrets(manual), []);
    assert.deepEqual(
      p.programEnv(manual, () => "x"),
      {},
    );
    assert.deepEqual(
      await p.resolveZones(manual, {}, async () => {
        throw new Error("no request is made");
      }),
      {},
    );
    // On a host with no tunnel, a cloudflare DNS needs the token and a manual one does not.
    const noTunnel = (dns: object) =>
      HostSpecSchema.parse({
        ...JSON.parse(JSON.stringify(cf)),
        machine: { provider: "existing" },
        runtime: "compose",
        transport: {
          provider: "ssh",
          ssh: { address: "198.51.100.7", user: "ubuntu" },
        },
        ingress: { provider: "none" },
        dns,
      });
    assert.ok(
      requiredSecrets(noTunnel({ zones: cf.dns.zones }))
        .map((r) => r.name)
        .includes("cloudflareApiKey"),
    );
    const own = noTunnel({ provider: "manual", zones: cf.dns.zones });
    assert.ok(
      !requiredSecrets(own)
        .map((r) => r.name)
        .includes("cloudflareApiKey"),
    );
  });

  it("manual: publish and remove make no API call and say what the owner must make true", async () => {
    const input = await loadInput("engineer", "alice");
    const spec = HostSpecSchema.parse({
      ...JSON.parse(JSON.stringify(input.spec)),
      dns: { provider: "manual", zones: input.spec.dns.zones },
    });
    const plan = planContainer(input.manifest, spec, "alice", input.zone);
    const { fetch, calls } = fakeFetch([
      () => {
        throw new Error("no request is made");
      },
    ]);
    const logs: string[] = [];
    const base = {
      spec,
      plan,
      secrets: CONTAINER_SECRETS,
      fetch,
      log: (l: string) => logs.push(l),
    };
    const published = await publishContainerDns({ ...base, tunnelId: "tid-1" });
    assert.deepEqual(published, {
      created: [],
      adopted: [],
      updated: [],
      unchanged: [],
      deleted: [],
      refused: [],
    });
    assert.ok(logs.join("\n").includes("provider is manual — nothing written"));
    assert.ok(logs.join("\n").includes("tid-1.cfargotunnel.com"));
    await removeContainerDns(base);
    assert.ok(logs.join("\n").includes("nothing removed"));
    assert.deepEqual(calls, []);
  });
});
