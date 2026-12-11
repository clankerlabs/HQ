import { computeProvider } from "../src/providers/compute/index.js";
import { EXISTING_HOST_BOOTSTRAP } from "../src/providers/compute/existing-host.js";
import { freshSpec } from "./helpers/specs.js";

/**
 * The compute seam's contract, per provider. The host engine asks these
 * questions and nothing else (`tests/no-vendor-branches.test.ts` keeps it so).
 */
describe("computeProvider", () => {
  const hetzner = freshSpec();
  const own = freshSpec({
    compute: {
      provider: "existing-host",
      existingHost: { address: "198.51.100.7", sshUser: "ubuntu" },
    },
    ingress: { provider: "none" },
  } as never);

  it("selects the provider the spec names", () => {
    expect(computeProvider(hetzner).id).toBe("hetzner");
    expect(computeProvider(own).id).toBe("existing-host");
  });

  it("hetzner: creates the server, owns the firewall, logs in as root, authenticates with its token", () => {
    const p = computeProvider(hetzner);
    expect(p.createsServer).toBe(true);
    expect(p.ownsFirewall).toBe(true);
    expect(p.sshUser(hetzner)).toBe("root");
    expect(p.staticAddress(hetzner)).toBeUndefined();
    expect(p.firstBootScript).toBeUndefined();
    expect(
      p.credentialEnv(hetzner, (ref) => (ref ? `value-of(${ref})` : undefined)),
    ).toEqual({ HCLOUD_TOKEN: expect.stringMatching(/^value-of\(secret:/) });
    expect(p.preflightSecrets(hetzner)).toEqual([
      {
        ref: hetzner.compute.hetzner?.tokenFrom,
        why: expect.stringContaining("hcloud"),
      },
    ]);
  });

  it("existing-host: creates nothing, owns no firewall, states its own address and login, brings its own first-boot script, needs no cloud credential", () => {
    const p = computeProvider(own);
    expect(p.createsServer).toBe(false);
    expect(p.ownsFirewall).toBe(false);
    expect(p.sshUser(own)).toBe("ubuntu");
    expect(p.staticAddress(own)).toBe("198.51.100.7");
    expect(p.firstBootScript).toBe(EXISTING_HOST_BOOTSTRAP);
    expect(p.credentialEnv(own, () => "x")).toEqual({});
    expect(p.preflightSecrets(own)).toEqual([]);
  });
});
