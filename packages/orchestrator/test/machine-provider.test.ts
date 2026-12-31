import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { machineProvider } from "../src/providers/machine/index.ts";
import { EXISTING_HOST_BOOTSTRAP } from "../src/providers/machine/existing.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { freshSpec } from "./helpers/specs.ts";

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
    assert.equal(machineProvider(hetzner).id, "hetzner");
    assert.equal(machineProvider(own).id, "existing");
  });

  it("an existing host is the machine its transport reaches: a server over ssh, this machine, a cluster", () => {
    const local = freshSpec({
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
      image: { namespace: "localhost/hq" },
    } as never);
    // ssh: a server the engine may install on, logged in to.
    assert.equal(machineProvider(own).ownsMachine, true);
    assert.equal(machineProvider(own).onThisMachine, false);
    // local: the machine the engine runs on, which it only checks.
    assert.equal(machineProvider(local).ownsMachine, false);
    assert.equal(machineProvider(local).onThisMachine, true);
  });

  it("the capability flags of every provider agree: a machine whose firewall the engine owns is one it creates", () => {
    for (const spec of [hetzner, own]) {
      const p = machineProvider(spec);
      if (p.ownsFirewall) assert.equal(p.createsServer, true);
      if (p.onThisMachine) assert.equal(p.ownsMachine, false);
    }
  });

  it("hetzner: creates the server, owns the firewall, logs in as root, authenticates with its token", () => {
    const p = machineProvider(hetzner);
    assert.equal(p.createsServer, true);
    assert.equal(p.ownsFirewall, true);
    assert.equal(p.sshUser(hetzner), "root");
    assert.equal(p.staticAddress(hetzner), undefined);
    assert.equal(p.firstBootScript(hetzner), undefined);
    const got = p.credentialEnv(hetzner, (ref) =>
      ref ? `value-of(${ref})` : undefined,
    );
    assert.deepEqual(got, { HCLOUD_TOKEN: got.HCLOUD_TOKEN });
    assert.match(got.HCLOUD_TOKEN!, /^value-of\(secret:/);
    const got2 = p.preflightSecrets(hetzner);
    assert.equal(got2.length, 1);
    assert.deepEqual(got2[0]!, {
      ref: hetzner.machine.hetzner?.tokenFrom,
      why: got2[0]!.why,
    });
    assert.ok(got2[0]!.why.includes("hcloud"), got2[0]!.why);
  });

  it("an existing server: creates nothing, owns no firewall, states its own address and login, brings its own first-boot script, needs no cloud credential", () => {
    const p = machineProvider(own);
    assert.equal(p.createsServer, false);
    assert.equal(p.ownsFirewall, false);
    assert.equal(p.sshUser(own), "ubuntu");
    assert.equal(p.staticAddress(own), "198.51.100.7");
    assert.equal(p.firstBootScript(own), EXISTING_HOST_BOOTSTRAP);
    assert.deepEqual(
      p.credentialEnv(own, () => "x"),
      {},
    );
    assert.deepEqual(p.preflightSecrets(own), []);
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
      image: { namespace: "localhost/hq" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
    };
    const docker = HostSpecSchema.parse(base as never);
    const podman = HostSpecSchema.parse({
      ...base,
      containerEngine: "podman",
    } as never);
    const forDocker = machineProvider(docker).firstBootScript(docker)!;
    const forPodman = machineProvider(podman).firstBootScript(podman)!;
    assert.ok(forDocker.includes("docker info"), forDocker);
    assert.ok(!forDocker.includes("podman"), forDocker);
    assert.ok(forPodman.includes("podman info"), forPodman);
    assert.ok(forPodman.includes("podman compose version"), forPodman);
    assert.ok(!forPodman.includes("docker info"), forPodman);
  });
});
