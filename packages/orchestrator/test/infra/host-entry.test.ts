import { adoptedIgnores } from "../../src/infra/host-entry.js";

describe("adoptedIgnores", () => {
  it("ignores, for good, what the cloud never returns on a server read", () => {
    expect(adoptedIgnores("hcloud:index/server:Server")).toEqual(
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
      adoptedIgnores(
        "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      ),
    ).toEqual(["tunnelSecret"]);
  });
  it("ignores nothing on any other type (a firewall or a record still diffs)", () => {
    expect(adoptedIgnores("hcloud:index/firewall:Firewall")).toEqual([]);
    expect(adoptedIgnores("cloudflare:index/dnsRecord:DnsRecord")).toEqual([]);
  });
});
