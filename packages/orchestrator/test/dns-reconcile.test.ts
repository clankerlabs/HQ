import { fakeFetch } from "./helpers/fake-fetch.js";
import { assertOwned, resolveZoneId } from "../src/providers/dns/cloudflare.js";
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

describe("DNS records", () => {
  it("owns a record only by this host's tag, never by its name", () => {
    const record = {
      id: "x",
      name: "dev-alice.acme.example",
      type: "CNAME",
      content: "someone-else",
      proxied: true,
      comment: "handmade",
    };
    expect(assertOwned(record, TAG)).toBe(false);
    expect(assertOwned({ ...record, comment: TAG }, TAG)).toBe(true);
    // Another host's tag is foreign too.
    expect(
      assertOwned({ ...record, comment: "managed-by=factory/other-host" }, TAG),
    ).toBe(false);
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
