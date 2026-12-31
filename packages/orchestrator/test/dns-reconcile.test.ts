import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { assertOwned, resolveZoneId } from "../src/providers/dns/cloudflare.ts";
import {
  fetchTunnelToken,
  tunnelCnameTarget,
} from "../src/providers/ingress/cloudflare-tunnel.ts";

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
    assert.equal(assertOwned(record, TAG), false);
    assert.equal(assertOwned({ ...record, comment: TAG }, TAG), true);
    // Another host's tag is foreign too.
    assert.equal(
      assertOwned({ ...record, comment: "managed-by=factory/other-host" }, TAG),
      false,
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
    assert.equal(
      await resolveZoneId({ zone: "acme.example", apiToken: "t", fetch }),
      "zid",
    );
    await assert.rejects(
      resolveZoneId({ zone: "nope.example", apiToken: "t", fetch }),
      { message: /not in this account/ },
    );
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
    assert.equal(
      await fetchTunnelToken({
        accountId: "acct",
        tunnelId: "tid",
        apiToken: "cf-token",
        fetch,
      }),
      "eyJ.JWT",
    );
    assert.equal(calls[0]!.headers.Authorization, "Bearer cf-token");
    assert.equal(tunnelCnameTarget("tid"), "tid.cfargotunnel.com");
  });
});
