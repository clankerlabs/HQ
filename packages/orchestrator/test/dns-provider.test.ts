import { dnsProvider } from "../src/providers/dns/index.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import {
  publishContainerDns,
  removeContainerDns,
} from "../src/container/dns.js";
import { planContainer } from "../src/plan.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { freshSpec } from "./helpers/specs.js";
import { CONTAINER_SECRETS, loadInput } from "./container/helpers.js";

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
    expect(dnsProvider(cf).id).toBe("cloudflare");
    expect(dnsProvider(manual).id).toBe("manual");
  });

  it("cloudflare: its token is required, joins the program's one-token check only when the program writes DNS or buckets, and resolves the gateway's zone", async () => {
    const p = dnsProvider(cf);
    expect(p.preflightSecrets(cf)).toEqual([
      { ref: cf.dns.tokenFrom, why: expect.stringContaining("records") },
    ]);
    const get = (ref: string) => `v(${ref})`;
    expect(p.programEnv(cf, get)).toEqual(
      cf.gateway || cf.resources.r2.length
        ? { CLOUDFLARE_API_TOKEN: `v(${cf.dns.tokenFrom})` }
        : {},
    );
    const withGateway = freshSpec({
      gateway: { host: `api.${cf.dns.zones[0]}`, imageTag: "v1.0.0" },
    } as never);
    expect(p.programEnv(withGateway, get)).toEqual({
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
    expect(zones).toEqual({ [withGateway.dns.zones[0]!]: "zone-7" });
    expect(calls).toHaveLength(1);
  });

  it("manual: no credential, no zone lookup, no program record — and the host's required secrets lose the DNS token", async () => {
    const p = dnsProvider(manual);
    expect(p.preflightSecrets(manual)).toEqual([]);
    expect(p.programEnv(manual, () => "x")).toEqual({});
    await expect(
      p.resolveZones(manual, {}, async () => {
        throw new Error("no request is made");
      }),
    ).resolves.toEqual({});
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
    expect(
      requiredSecrets(noTunnel({ zones: cf.dns.zones })).map((r) => r.name),
    ).toContain("cloudflareApiKey");
    const own = noTunnel({ provider: "manual", zones: cf.dns.zones });
    expect(requiredSecrets(own).map((r) => r.name)).not.toContain(
      "cloudflareApiKey",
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
    expect(published).toEqual({
      created: [],
      adopted: [],
      updated: [],
      unchanged: [],
      deleted: [],
      refused: [],
    });
    expect(logs.join("\n")).toContain("provider is manual — nothing written");
    expect(logs.join("\n")).toContain("tid-1.cfargotunnel.com");
    await removeContainerDns(base);
    expect(logs.join("\n")).toContain("nothing removed");
    expect(calls).toEqual([]);
  });
});
