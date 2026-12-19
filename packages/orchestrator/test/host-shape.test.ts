import { describe, it, expect } from "@jest/globals";
import {
  HostSpecSchema,
  COMPUTE_REPLACED,
  type HostSpecInput,
} from "../src/schema/host.js";
import { machineProvider } from "../src/providers/machine/index.js";
import { assertRuntimeBuilt, runtimeOf } from "../src/runtime/index.js";
import { shellArgv } from "../src/container/shell.js";
import { PROFILE_IDS } from "../src/profiles.js";

/**
 * The host spec says what the host is with three keys: `machine` (what the engine creates), `runtime` (how pods
 * run) and `transport` (how the engine reaches it). A combination that cannot work is refused with its reason;
 * an old spec's `compute:` and the values it used are refused with the new shape in the message, and there is
 * no alias. `kubernetes` is named by the schema and refused by every verb until it is built. A host is one of the
 * profiles (`src/profiles.ts`): a combination no profile has, such as `in-place`, is refused by the schema.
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
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    ...over,
  }) as HostSpecInput;

const issues = (input: HostSpecInput) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

describe("machine, runtime and transport", () => {
  it("a server you run, over ssh, with Compose, is a host", () => {
    expect(issues(spec())).toEqual([]);
    const parsed = HostSpecSchema.parse(spec());
    expect(parsed.machine.provider).toBe("existing");
    expect(parsed.runtime).toBe("compose");
    expect(parsed.transport.provider).toBe("ssh");
  });

  it.each([
    [
      "compose over kube",
      { transport: { provider: "kube" } },
      /^transport\.provider: `runtime: compose` runs pods on a machine's Docker, and `kube` reaches a cluster's API/,
    ],
    [
      "kubernetes without kube",
      { runtime: "kubernetes" },
      /^transport\.provider: `runtime: kubernetes` runs pods through a cluster's API, which only `transport\.provider: kube` reaches \(not `ssh`\)/,
    ],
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
      "a cluster created on a cloud",
      {
        machine: { provider: "hetzner" },
        runtime: "kubernetes",
        transport: { provider: "kube" },
      },
      /^machine\.provider: `transport\.provider: kube` reaches a cluster: one you already have \(`machine\.provider: existing`\) or a kind cluster the engine makes on this machine/,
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
      "a kind cluster run with Compose",
      {
        machine: { provider: "kind" },
        transport: { provider: "local" },
      },
      /^runtime: `machine\.provider: kind` makes a kind cluster, which runs pods with `runtime: kubernetes`/,
    ],
    [
      "a kind cluster reached over ssh",
      {
        machine: { provider: "kind" },
        runtime: "kubernetes",
        transport: { provider: "ssh" },
      },
      /^transport\.provider: `machine\.provider: kind` makes a kind cluster, which .* is reached over its API with `transport\.provider: kube`/,
    ],
    [
      "a kind block under another machine",
      {
        machine: {
          provider: "existing",
          firewall: { ssh: true },
          kind: { port: 8080 },
        },
      },
      /^machine\.kind: `machine\.kind` belongs to `machine\.provider: kind`/,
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
  ])("refuses %s, with the reason", (_name, over, reason) => {
    expect(issues(spec(over))).toContainEqual(expect.stringMatching(reason));
  });

  it("refuses a spec that still says `compute:`, naming the three keys, with no alias", () => {
    const { machine, runtime, transport, ...rest } = spec() as Record<
      string,
      unknown
    >;
    void machine;
    void runtime;
    void transport;
    const old = {
      ...rest,
      compute: {
        provider: "existing-host",
        existingHost: { address: "203.0.113.7" },
      },
    } as unknown as HostSpecInput;
    const found = issues(old);
    expect(found).toContainEqual(`: ${COMPUTE_REPLACED}`);
    expect(COMPUTE_REPLACED).toContain("`machine.provider`");
    expect(COMPUTE_REPLACED).toContain("`runtime`");
    expect(COMPUTE_REPLACED).toContain("`transport.provider`");
    // Beside the new keys, too: `compute` is never read.
    expect(
      issues({ ...spec(), compute: {} } as unknown as HostSpecInput),
    ).toEqual([`: ${COMPUTE_REPLACED}`]);
  });

  it.each([
    [
      { machine: { provider: "existing-host" } },
      /^machine\.provider: `existing-host` is now `existing`/,
    ],
    [
      { machine: { provider: "local" } },
      /^machine\.provider: `local` is now `existing`/,
    ],
    [
      { access: { provider: "ssh-direct" } },
      /^access\.provider: `access\.provider: ssh-direct` is gone: .*`transport\.provider` \(`ssh`\)/,
    ],
    [
      {
        state: {
          provider: "orchestrator",
          orchestrator: { backend: "local" },
        },
      },
      /^state\.orchestrator\.backend: .*`file`/,
    ],
    [
      {
        state: {
          provider: "orchestrator",
          orchestrator: { backend: "cloudflare", accountId: "0".repeat(32) },
        },
      },
      /^state\.orchestrator\.backend: .*`r2`/,
    ],
    [
      {
        state: {
          provider: "orchestrator",
          orchestrator: { backend: "aws", region: "eu-west-1" },
        },
      },
      /^state\.orchestrator\.backend: .*`s3`/,
    ],
    [{ runtime: "docker" }, /^runtime: one of compose, kubernetes, in-place/],
  ])(
    "refuses an old or unknown value with the new one in the message",
    (over, reason) => {
      expect(issues(spec(over))).toContainEqual(expect.stringMatching(reason));
    },
  );

  it("names kubernetes, and every verb refuses it until it is built", () => {
    const cluster = HostSpecSchema.parse(
      spec({
        runtime: "kubernetes",
        transport: { provider: "kube" },
        machine: { provider: "existing" },
      }),
    );
    expect(runtimeOf(cluster).built).toBe(false);
    expect(() => assertRuntimeBuilt(cluster)).toThrow(
      /^host box: pods on a cluster \(`runtime: kubernetes`\) are not built in this release/,
    );
    expect(() => machineProvider(cluster)).toThrow(/not built in this release/);
    const target = { container: "c", user: "u", dir: "/w", label: "o/r" };
    expect(() => shellArgv(cluster, target, { tty: false })).toThrow(
      /runtime: kubernetes.*not built/,
    );
    expect(runtimeOf(HostSpecSchema.parse(spec())).built).toBe(true);
  });

  it("refuses a combination that is no profile's host, naming the six shapes", () => {
    const found = issues(
      spec({
        runtime: "in-place",
        transport: { provider: "local" },
        machine: { provider: "existing" },
      }),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^runtime: `machine\.provider: existing`, `runtime: in-place`, `transport\.provider: local` is no profile's host: a host is one of docker \(machine existing, runtime compose, transport local\); kind /,
    );
    for (const id of PROFILE_IDS) expect(found[0]).toContain(`${id} (`);
    // A server your own program hands over is the ssh profile's shape.
    expect(
      issues(
        spec({
          machine: {
            provider: "exec",
            exec: { command: ["./machines.mjs"] },
            firewall: { ssh: true },
          },
          transport: { provider: "ssh" },
        }),
      ).filter((i) => i.includes("no profile's host")),
    ).toEqual([]);
  });

  it("container shell names the transport of a host that is not this machine", () => {
    expect(() =>
      shellArgv(
        HostSpecSchema.parse(spec()),
        { container: "c", user: "u", dir: "/w", label: "o/r" },
        { tty: false },
      ),
    ).toThrow(/host box is reached over ssh: use the ssh line/);
  });
});
