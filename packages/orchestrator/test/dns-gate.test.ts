import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertNoDnsDeletions, type Step } from "../src/host/dns-gate.ts";

/** The DNS gate: fail closed, named overrides. */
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
  it("refuses delete/replace of a DnsRecord; ALLOW_DNS_DELETION=<reason> permits and records the reason", () => {
    const steps: Step[] = [
      ["delete", dnsDelete.type, dnsDelete.urn],
      ["update", serverUpdate.type, serverUpdate.urn],
    ];
    const refused = assertNoDnsDeletions({ steps });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "dns-deletion");
    const allowed = assertNoDnsDeletions({
      steps,
      allowDeletion: "cutover to the new tunnel",
    });
    assert.equal(allowed.ok, true);
    assert.ok(
      allowed.lines.join("\n").includes("Reason: cutover to the new tunnel"),
    );
  });

  for (const op of ["delete", "replace", "delete-replaced"])
    it(`\`${op}\` on a DnsRecord is dangerous`, () => {
      assert.equal(
        assertNoDnsDeletions({ steps: [[op, dnsDelete.type, dnsDelete.urn]] })
          .ok,
        false,
      );
    });

  it("guards another DNS provider's records the same way (a wildcard record of the host program)", () => {
    const urn = "urn:pulumi:h::a::aws:route53/record:Record::host-wildcard-dns";
    const refused = assertNoDnsDeletions({
      steps: [["replace", "aws:route53/record:Record", urn]],
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "dns-deletion");
    assert.equal(
      assertNoDnsDeletions({
        steps: [["create", "aws:route53/record:Record", urn]],
      }).ok,
      true,
    );
  });

  it("a plan with only non-DNS changes passes and reports the count", () => {
    const r = assertNoDnsDeletions({
      steps: [
        ["update", serverUpdate.type, serverUpdate.urn],
        ["same", "hcloud:index/firewall:Firewall", "urn:x"],
      ],
    });
    assert.equal(r.ok, true);
    assert.ok(
      r.lines
        .join("\n")
        .includes("No DNS deletions planned. (2 planned steps inspected.)"),
    );
  });
});
