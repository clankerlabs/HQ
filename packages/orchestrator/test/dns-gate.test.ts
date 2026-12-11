import { assertNoDnsDeletions, collectSteps } from "../src/host/dns-gate.js";

/** The DNS gate: fail closed, both JSON shapes, named overrides. */
const dnsDelete = {
  op: "delete",
  type: "cloudflare:index/dnsRecord:DnsRecord",
  urn: "urn:pulumi:s::p::cloudflare:index/dnsRecord:DnsRecord::host-gateway-dns",
};
const serverUpdate = {
  op: "update",
  type: "hcloud:index/server:Server",
  urn: "urn:pulumi:s::p::hcloud:index/server:Server::host",
};

describe("DNS deletion gate", () => {
  it("parses the whole-document shape and the event-stream shape, unioned and deduplicated", () => {
    const doc = JSON.stringify({ steps: [dnsDelete, serverUpdate] });
    expect(collectSteps(doc)).toEqual([
      ["delete", dnsDelete.type, dnsDelete.urn],
      ["update", serverUpdate.type, serverUpdate.urn],
    ]);
    const stream = [
      JSON.stringify({ resourcePreEvent: { metadata: dnsDelete } }),
      JSON.stringify({ resourcePreEvent: { metadata: dnsDelete } }),
    ].join("\n");
    expect(collectSteps(stream)).toEqual([
      ["delete", dnsDelete.type, dnsDelete.urn],
    ]);
    // A one-line event stream is ALSO valid JSON as a whole document.
    expect(
      collectSteps(
        JSON.stringify({ resourcePreEvent: { metadata: dnsDelete } }),
      ),
    ).toEqual([["delete", dnsDelete.type, dnsDelete.urn]]);
  });

  it("refuses delete/replace of a DnsRecord; ALLOW_DNS_DELETION=<reason> permits and records the reason", () => {
    const steps = collectSteps(
      JSON.stringify({ steps: [dnsDelete, serverUpdate] }),
    );
    const refused = assertNoDnsDeletions({ steps });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe("dns-deletion");
    const allowed = assertNoDnsDeletions({
      steps,
      allowDeletion: "cutover to the new tunnel",
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.lines.join("\n")).toContain(
      "Reason: cutover to the new tunnel",
    );
  });

  it.each(["delete", "replace", "delete-replaced"])(
    "`%s` on a DnsRecord is dangerous",
    (op) => {
      expect(
        assertNoDnsDeletions({ steps: [[op, dnsDelete.type, dnsDelete.urn]] })
          .ok,
      ).toBe(false);
    },
  );

  it("guards another DNS provider's records the same way (a wildcard record of the host program)", () => {
    const urn = "urn:pulumi:h::a::aws:route53/record:Record::host-wildcard-dns";
    const refused = assertNoDnsDeletions({
      steps: [["replace", "aws:route53/record:Record", urn]],
    });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe("dns-deletion");
    expect(
      assertNoDnsDeletions({
        steps: [["create", "aws:route53/record:Record", urn]],
      }).ok,
    ).toBe(true);
  });

  it("fails CLOSED on an empty or unparseable preview; ALLOW_EMPTY_PREVIEW=<reason> overrides", () => {
    expect(assertNoDnsDeletions({ steps: collectSteps("") }).reason).toBe(
      "empty-preview",
    );
    expect(
      assertNoDnsDeletions({ steps: collectSteps("not json at all") }).reason,
    ).toBe("empty-preview");
    expect(
      assertNoDnsDeletions({
        steps: [],
        allowEmpty: "first run, nothing to plan",
      }).ok,
    ).toBe(true);
  });

  it("a plan with only non-DNS changes passes and reports the count", () => {
    const r = assertNoDnsDeletions({
      steps: [
        ["update", serverUpdate.type, serverUpdate.urn],
        ["same", "hcloud:index/firewall:Firewall", "urn:x"],
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toContain(
      "No DNS deletions planned. (2 planned steps inspected.)",
    );
  });
});
