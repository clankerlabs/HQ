import { machineProvider } from "../src/providers/machine/index.js";
import { EXISTING_HOST_BOOTSTRAP } from "../src/providers/machine/existing.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { freshSpec } from "./helpers/specs.js";

/**
 * The machine seam's contract, per provider. The host engine asks these
 * questions and nothing else (`tests/no-vendor-branches.test.ts` keeps it so).
 */
describe("machineProvider", () => {
  const hetzner = freshSpec();
  const own = freshSpec({
    machine: { provider: "existing" },
    runtime: "compose",
    transport: {
      provider: "ssh",
      ssh: { address: "198.51.100.7", user: "ubuntu" },
    },
    ingress: { provider: "none" },
  } as never);

  it("selects the provider the spec names", () => {
    expect(machineProvider(hetzner).id).toBe("hetzner");
    expect(machineProvider(own).id).toBe("existing");
  });

  it("an existing host is the machine its transport reaches: a server over ssh, this machine, a cluster", () => {
    const local = freshSpec({
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
    } as never);
    // ssh: a server the engine may install on, logged in to.
    expect(machineProvider(own).ownsMachine).toBe(true);
    expect(machineProvider(own).onThisMachine).toBe(false);
    // local: the machine the engine runs on, which it only checks.
    expect(machineProvider(local).ownsMachine).toBe(false);
    expect(machineProvider(local).onThisMachine).toBe(true);
  });

  it("the capability flags of every provider agree: a machine handed over or whose firewall the engine owns is one it creates", () => {
    for (const spec of [hetzner, own]) {
      const p = machineProvider(spec);
      if (p.handedOver) expect(p.createsServer).toBe(true);
      if (p.ownsFirewall) expect(p.createsServer).toBe(true);
      if (p.onThisMachine) expect(p.ownsMachine).toBe(false);
    }
  });

  it("hetzner: creates the server, owns the firewall, logs in as root, authenticates with its token", () => {
    const p = machineProvider(hetzner);
    expect(p.createsServer).toBe(true);
    expect(p.ownsFirewall).toBe(true);
    expect(p.sshUser(hetzner)).toBe("root");
    expect(p.staticAddress(hetzner)).toBeUndefined();
    expect(p.firstBootScript(hetzner)).toBeUndefined();
    expect(
      p.credentialEnv(hetzner, (ref) => (ref ? `value-of(${ref})` : undefined)),
    ).toEqual({ HCLOUD_TOKEN: expect.stringMatching(/^value-of\(secret:/) });
    expect(p.preflightSecrets(hetzner)).toEqual([
      {
        ref: hetzner.machine.hetzner?.tokenFrom,
        why: expect.stringContaining("hcloud"),
      },
    ]);
  });

  it("an existing server: creates nothing, owns no firewall, states its own address and login, brings its own first-boot script, needs no cloud credential", () => {
    const p = machineProvider(own);
    expect(p.createsServer).toBe(false);
    expect(p.ownsFirewall).toBe(false);
    expect(p.sshUser(own)).toBe("ubuntu");
    expect(p.staticAddress(own)).toBe("198.51.100.7");
    expect(p.firstBootScript(own)).toBe(EXISTING_HOST_BOOTSTRAP);
    expect(p.credentialEnv(own, () => "x")).toEqual({});
    expect(p.preflightSecrets(own)).toEqual([]);
  });

  it("this machine: the check it runs ahead of the converge asks the engine the spec names", () => {
    const base = {
      id: "local",
      namePrefix: "local",
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    };
    const docker = HostSpecSchema.parse(base as never);
    const podman = HostSpecSchema.parse({
      ...base,
      containerEngine: "podman",
    } as never);
    const forDocker = machineProvider(docker).firstBootScript(docker)!;
    const forPodman = machineProvider(podman).firstBootScript(podman)!;
    expect(forDocker).toContain("docker info");
    expect(forDocker).not.toContain("podman");
    expect(forPodman).toContain("podman info");
    expect(forPodman).toContain("podman compose version");
    expect(forPodman).not.toContain("docker info");
  });
});
