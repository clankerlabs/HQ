import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ignoredInputs } from "../../src/providers/ignored-inputs.ts";

describe("ignoredInputs", () => {
  it("ignores, for good, what the cloud never returns on a server read", () => {
    assert.deepEqual(
      [
        "userData",
        "sshKeys",
        "image",
        "allowDeprecatedImages",
        "ignoreRemoteFirewallIds",
        "keepDisk",
        "shutdownBeforeDeletion",
      ].filter((x) => !ignoredInputs("hcloud:index/server:Server").includes(x)),
      [],
    );
  });
  it("ignores the tunnel's write-only secret", () => {
    assert.deepEqual(
      ignoredInputs(
        "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      ),
      ["tunnelSecret"],
    );
  });
  it("ignores nothing on any other type (a firewall or a record still diffs)", () => {
    assert.deepEqual(ignoredInputs("hcloud:index/firewall:Firewall"), []);
    assert.deepEqual(ignoredInputs("cloudflare:index/dnsRecord:DnsRecord"), []);
  });
});
