import { fakeFetch } from "./helpers/fake-fetch.js";
import {
  assertOwned,
  reconcileRecords,
  resolveZoneId,
} from "../src/providers/dns/cloudflare.js";
import {
  fetchTunnelToken,
  tunnelCnameTarget,
} from "../src/providers/ingress/cloudflare-tunnel.js";

/**
 * Container records are API writes with an IN-CODE ownership assertion:
 * only a record whose `comment` is this host's tag is ever updated or
 * deleted; a name alone never grants ownership.
 */
const TAG = "managed-by=factory/acme-hel1";
const zone = "z1";
const api =
  (name: string, records: unknown[]) => (c: { url: string; method: string }) =>
    c.method === "GET" &&
    c.url.includes(`dns_records?name=${encodeURIComponent(name)}`)
      ? { body: { success: true, result: records } }
      : undefined;
const ok = (c: { method: string }) =>
  c.method !== "GET" ? { body: { success: true, result: {} } } : undefined;

describe("DNS reconciler", () => {
  it("creates a missing record with the owner tag, proxied, ttl auto", async () => {
    const { fetch, calls } = fakeFetch([api("dev-alice.acme.example", []), ok]);
    const r = await reconcileRecords({
      zoneId: zone,
      ownerTag: TAG,
      desired: [
        { name: "dev-alice.acme.example", target: "tid.cfargotunnel.com" },
      ],
      apiToken: "t",
      fetch,
    });
    expect(r.created).toEqual(["dev-alice.acme.example"]);
    const post = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({
      type: "CNAME",
      name: "dev-alice.acme.example",
      content: "tid.cfargotunnel.com",
      proxied: true,
      ttl: 1,
      comment: TAG,
    });
  });

  it("updates our own record when the target changed, leaves it when unchanged", async () => {
    const mine = {
      id: "r1",
      name: "dev-alice.acme.example",
      type: "CNAME",
      content: "old.cfargotunnel.com",
      proxied: true,
      comment: TAG,
    };
    const a = fakeFetch([api(mine.name, [mine]), ok]);
    expect(
      (
        await reconcileRecords({
          zoneId: zone,
          ownerTag: TAG,
          desired: [{ name: mine.name, target: "new.cfargotunnel.com" }],
          apiToken: "t",
          fetch: a.fetch,
        })
      ).updated,
    ).toEqual([mine.name]);
    expect(a.calls.find((c) => c.method === "PUT")!.url).toMatch(
      /dns_records\/r1$/,
    );
    const b = fakeFetch([
      api(mine.name, [{ ...mine, content: "same.cfargotunnel.com" }]),
      ok,
    ]);
    const r = await reconcileRecords({
      zoneId: zone,
      ownerTag: TAG,
      desired: [{ name: mine.name, target: "same.cfargotunnel.com" }],
      apiToken: "t",
      fetch: b.fetch,
    });
    expect(r.unchanged).toEqual([mine.name]);
    expect(b.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("REFUSES to update or delete a record that is not tagged as ours — reported, untouched", async () => {
    const foreign = {
      id: "x",
      name: "dev-alice.acme.example",
      type: "CNAME",
      content: "someone-else",
      proxied: true,
      comment: "handmade",
    };
    const { fetch, calls } = fakeFetch([api(foreign.name, [foreign]), ok]);
    const r = await reconcileRecords({
      zoneId: zone,
      ownerTag: TAG,
      desired: [{ name: foreign.name, target: "tid.cfargotunnel.com" }],
      remove: [foreign.name],
      apiToken: "t",
      fetch,
    });
    expect(r.refused).toEqual([
      { name: foreign.name, comment: "handmade" },
      { name: foreign.name, comment: "handmade" },
    ]);
    expect(r.created).toEqual([]);
    expect(r.deleted).toEqual([]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(assertOwned(foreign, TAG)).toBe(false);
    expect(assertOwned({ ...foreign, comment: TAG }, TAG)).toBe(true);
    // Another host's tag is foreign too.
    expect(
      assertOwned(
        { ...foreign, comment: "managed-by=factory/other-host" },
        TAG,
      ),
    ).toBe(false);
  });

  it("deletes our own record on remove", async () => {
    const mine = {
      id: "r9",
      name: "dev-bob.acme.example",
      type: "CNAME",
      content: "c",
      proxied: true,
      comment: TAG,
    };
    const { fetch, calls } = fakeFetch([api(mine.name, [mine]), ok]);
    const r = await reconcileRecords({
      zoneId: zone,
      ownerTag: TAG,
      desired: [],
      remove: [mine.name],
      apiToken: "t",
      fetch,
    });
    expect(r.deleted).toEqual([mine.name]);
    expect(calls.find((c) => c.method === "DELETE")!.url).toMatch(
      /dns_records\/r9$/,
    );
  });

  it("resolveZoneId finds the exact zone and refuses an unknown one", async () => {
    const { fetch } = fakeFetch([
      (c) =>
        c.url.includes("/zones?name=acme.example")
          ? {
              body: {
                success: true,
                result: [{ id: "zid", name: "acme.example" }],
              },
            }
          : { body: { success: true, result: [] } },
    ]);
    await expect(
      resolveZoneId({ zone: "acme.example", apiToken: "t", fetch }),
    ).resolves.toBe("zid");
    await expect(
      resolveZoneId({ zone: "nope.example", apiToken: "t", fetch }),
    ).rejects.toThrow(/not in this account/);
  });
});

describe("tunnel token (runner side)", () => {
  it("fetches the JWT with the ingress token; the value is never a stack output", async () => {
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url.endsWith("/cfd_tunnel/tid/token")
          ? { body: { success: true, result: "eyJ.JWT" } }
          : undefined,
    ]);
    await expect(
      fetchTunnelToken({
        accountId: "acct",
        tunnelId: "tid",
        apiToken: "cf-token",
        fetch,
      }),
    ).resolves.toBe("eyJ.JWT");
    expect(calls[0]!.headers.Authorization).toBe("Bearer cf-token");
    expect(tunnelCnameTarget("tid")).toBe("tid.cfargotunnel.com");
  });
});
