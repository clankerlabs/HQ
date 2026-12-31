import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { shellArgv } from "../src/container/shell.ts";
import { PROFILE_IDS } from "../src/host/profiles.ts";
import { hostIssues } from "./helpers/specs.ts";

/**
 * The host spec says what the host is with three keys: `machine` (what the engine creates), `runtime` (how pods
 * run) and `transport` (how the engine reaches it). A combination that cannot work is refused with its reason;
 * an old spec's `compute:` and the values it used are refused with the new shape in the message, and there is
 * no alias. A host is one of the
 * profiles (`src/host/profiles.ts`): a combination no profile has, such as `in-place`, is refused by the schema.
 */
const spec = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
    id: "box",
    namePrefix: "box",
    machine: { provider: "existing", firewall: { ssh: true } },
    runtime: "compose",
    transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
    ingress: { provider: "none" },
    access: { provider: "none" },
    image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
    ...over,
  }) as HostSpecInput;

describe("machine, runtime and transport", () => {
  it("a server you run, over ssh, with Compose, is a host", () => {
    assert.deepEqual(hostIssues(spec()), []);
    const parsed = HostSpecSchema.parse(spec());
    assert.equal(parsed.machine.provider, "existing");
    assert.equal(parsed.runtime, "compose");
    assert.equal(parsed.transport.provider, "ssh");
  });

  for (const [name, over, reason] of [
    [
      "in-place over ssh",
      { runtime: "in-place" },
      /^transport\.provider: `runtime: in-place` .*`ssh` would reach another one/,
    ],
    [
      "this machine created on a cloud",
      {
        machine: { provider: "hetzner" },
        transport: { provider: "local" },
      },
      /^machine\.provider: `transport\.provider: local` is the machine the engine runs on, which it does not create/,
    ],
    [
      "a server you run with no address",
      { transport: { provider: "ssh" } },
      /^transport\.ssh\.address: `machine\.provider: existing` over `ssh` needs `transport\.ssh\.address`/,
    ],
    [
      "an address for a server the engine creates",
      {
        machine: { provider: "hetzner" },
        transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
      },
      /^transport\.ssh\.address: `machine\.provider: hetzner` creates the server/,
    ],
    [
      "a login for a server the engine creates",
      {
        machine: { provider: "aws", aws: { region: "eu-west-1" } },
        transport: { provider: "ssh", ssh: { user: "admin" } },
      },
      /^transport\.ssh\.user: `machine\.provider: aws` creates the server with its own login/,
    ],
    [
      "a vendor block under another machine",
      {
        machine: {
          provider: "existing",
          firewall: { ssh: true },
          hetzner: { location: "hel1" },
        },
      },
      /^machine\.hetzner: `machine\.hetzner` belongs to `machine\.provider: hetzner`/,
    ],
    [
      "an ssh block on the local transport",
      {
        transport: { provider: "local", ssh: { address: "203.0.113.7" } },
        machine: { provider: "existing" },
      },
      /^transport\.ssh: `transport\.ssh` belongs to `transport\.provider: ssh`/,
    ],
    [
      "public ssh with no private network, not confirmed",
      { machine: { provider: "existing" } },
      /^machine\.firewall\.ssh: `transport\.provider: ssh` with `access\.provider: none` logs in on the public address/,
    ],
  ] as const)
    it(`refuses ${name}, with the reason`, () => {
      assert.ok(hostIssues(spec(over)).some((x) => reason.test(x)));
    });

  for (const [over, reason] of [
    [{ machine: { provider: "local" } }, /^machine\.provider: .*"existing"/],
    [{ access: { provider: "vpn" } }, /^access\.provider: .*"tailscale"/],
    [{ state: { backend: "local" } }, /^state\.backend: .*"file"/],
    [{ runtime: "docker" }, /^runtime: one of compose, in-place/],
  ] as const)
    it("refuses an unknown value with the known ones in the message", () => {
      assert.ok(hostIssues(spec(over as never)).some((x) => reason.test(x)));
    });

  it("refuses a combination that is no profile's host, naming the four shapes", () => {
    const found = hostIssues(
      spec({
        runtime: "in-place",
        transport: { provider: "local" },
        machine: { provider: "existing" },
      }),
    );
    assert.equal(found.length, 1);
    assert.match(
      found[0]!,
      /^runtime: `machine\.provider: existing`, `runtime: in-place`, `transport\.provider: local` is no profile's host: a host is one of docker \(machine existing, runtime compose, transport local\); ssh /,
    );
    for (const id of PROFILE_IDS) assert.ok(found[0]?.includes(`${id} (`));
    // A server your own program hands over is the ssh profile's shape.
    assert.deepEqual(
      hostIssues(
        spec({
          machine: {
            provider: "exec",
            exec: { command: ["./machines.mjs"] },
            firewall: { ssh: true },
          },
          transport: { provider: "ssh" },
        }),
      ).filter((i) => i.includes("no profile's host")),
      [],
    );
  });

  it("container shell names the transport of a host that is not this machine", () => {
    assert.throws(
      () =>
        shellArgv(
          HostSpecSchema.parse(spec()),
          { container: "c", user: "u", dir: "/w", label: "o/r" },
          { tty: false },
        ),
      { message: /host box is reached over ssh: use the ssh line/ },
    );
  });
});
