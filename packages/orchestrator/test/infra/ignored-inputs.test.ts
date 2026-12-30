import { ignoredInputs } from "../../src/providers/ignored-inputs.js";

describe("ignoredInputs", () => {
  it("ignores, for good, what the cloud never returns on a server read", () => {
    expect(ignoredInputs("hcloud:index/server:Server")).toEqual(
      expect.arrayContaining([
        "userData",
        "sshKeys",
        "image",
        "allowDeprecatedImages",
        "ignoreRemoteFirewallIds",
        "keepDisk",
        "shutdownBeforeDeletion",
      ]),
    );
  });
  it("ignores the tunnel's write-only secret", () => {
    expect(
      ignoredInputs(
        "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      ),
    ).toEqual(["tunnelSecret"]);
  });
  it("ignores nothing on any other type (a firewall or a record still diffs)", () => {
    expect(ignoredInputs("hcloud:index/firewall:Firewall")).toEqual([]);
    expect(ignoredInputs("cloudflare:index/dnsRecord:DnsRecord")).toEqual([]);
  });
});
