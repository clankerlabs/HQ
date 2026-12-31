import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as os from "node:os";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { localHostDir } from "../src/providers/machine/this-machine.ts";
import { manualDnsRecords } from "../src/init/init-host.ts";
import { accessProvider } from "../src/providers/access/index.ts";
import { experimentalHostNotes } from "../src/validate/experimental.ts";
import { hostIssues } from "./helpers/specs.ts";

/**
 * `transport.provider: local`: a host that is the machine the engine runs on (`machine: existing`,
 * `runtime: compose`). The acceptance of the schema: such a spec needs no zone, no address, no key
 * and no account; every key that would change a firewall, open a port or rewrite the container
 * engine's settings is refused with the rule in the message.
 */
const thisMachine = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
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
    ...over,
  }) as HostSpecInput;

describe("a host that is this machine", () => {
  it("validates with no dns block, no address, no key and no account", () => {
    const r = HostSpecSchema.safeParse(thisMachine());
    assert.deepEqual(r.error?.issues ?? [], []);
    const spec = r.data!;
    assertParts(spec.dns, { provider: "manual", zones: [] });
    assert.equal(spec.dns.zones.length, 0);
    assert.equal(spec.transport.local, undefined);
    assert.equal(spec.transport.provider, "local");
    const machine = machineProvider(spec);
    assert.equal(machine.createsServer, false);
    assert.equal(machine.ownsFirewall, false);
    assert.equal(machine.ownsMachine, false);
    assert.equal(machine.staticAddress(spec), "127.0.0.1");
    assert.deepEqual(machine.preflightSecrets(spec), []);
    assert.equal(machine.sshUser(spec), os.userInfo().username);
    assert.equal(accessProvider(spec).privateNetwork, false);
    assert.deepEqual(accessProvider(spec).preflightSecrets(spec), []);
  });

  it("runs its scripts as root only when the spec says so", () => {
    const spec = HostSpecSchema.parse(
      thisMachine({
        transport: { provider: "local", local: { runAs: "root" } },
      }),
    );
    assert.equal(machineProvider(spec).sshUser(spec), "root");
  });

  it("knows what the machine holds without being told", () => {
    const spec = HostSpecSchema.parse(thisMachine());
    const cap = machineProvider(spec).capacity(spec);
    assert.equal(cap?.label, "this machine");
    assert.equal(cap?.size.cpus, os.cpus().length);
  });

  it("refuses every key that would open a port or change a firewall, naming the rule", () => {
    for (const [key, value] of [
      ["ssh", true],
      ["web", true],
      ["host", true],
      ["mosh", true],
    ] as const) {
      const found = hostIssues(
        thisMachine({
          machine: { provider: "existing", firewall: { [key]: value } },
        }),
      );
      assert.ok(
        found.some((x) =>
          new RegExp(
            `^machine\\.firewall\\.${key}: .*the engine owns none and leaves this machine's own alone`,
          ).test(x),
        ),
      );
    }
  });

  it("refuses an ingress that serves the web from this machine's own ports", () => {
    assert.ok(
      hostIssues(
        thisMachine({
          ingress: { provider: "direct", tls: { email: "a@b.example" } },
          dns: { provider: "manual", zones: ["acme.example"] },
          machine: { provider: "existing", firewall: { web: true } },
        }),
      ).some((x) => /^ingress\.provider: .*opens no port/.test(x)),
    );
  });

  it("does not join someone's own machine to a tailnet", () => {
    assert.ok(
      hostIssues(
        thisMachine({
          access: {
            provider: "tailscale",
            tailscale: {
              tag: "tag:dev",
              oauthFrom: {
                clientId: "secret:TS_ID",
                clientSecret: "secret:TS_SECRET",
              },
            },
          },
        }),
      ).some((x) =>
        /^access\.provider: .*does not join it to a tailnet/.test(x),
      ),
    );
  });

  it("keeps the host's files in one folder of the user's, or /opt/factory as root", () => {
    const spec = HostSpecSchema.parse(thisMachine());
    const dir = machineProvider(spec).hostDir(spec);
    assert.equal(dir.endsWith("/hq/hosts/local"), true);
    assert.equal(
      localHostDir(spec, { XDG_DATA_HOME: "/data/me" }, () => "/home/me"),
      "/data/me/hq/hosts/local",
    );
    assert.equal(
      localHostDir(spec, {}, () => "/home/me"),
      path.join("/home/me", ".local", "share", "hq", "hosts", "local"),
    );
    assert.throws(() => localHostDir(spec, {}, () => "/home/my name"), {
      message:
        /set XDG_DATA_HOME to such a folder, or transport\.local\.runAs: root/,
    });
    const root = HostSpecSchema.parse(
      thisMachine({
        transport: { provider: "local", local: { runAs: "root" } },
      }),
    );
    assert.equal(machineProvider(root).hostDir(root), "/opt/factory");
  });

  it("leaves the container engine's settings alone", () => {
    assert.ok(
      hostIssues(thisMachine({ security: { userns: "remap" } })).some((x) =>
        /^security\.userns: .*the machine owner's/.test(x),
      ),
    );
  });

  it("`transport.local` belongs to the local transport, and this machine is never created", () => {
    assert.ok(
      hostIssues(
        thisMachine({
          transport: {
            provider: "ssh",
            ssh: { address: "203.0.113.7" },
            local: { runAs: "root" },
          },
        }),
      ).some((x) =>
        /^transport\.local: .*belongs to `transport\.provider: local`/.test(x),
      ),
    );
    assert.ok(
      hostIssues(thisMachine({ machine: { provider: "hetzner" } })).some((x) =>
        /^machine\.provider: `transport\.provider: local` is the machine the engine runs on/.test(
          x,
        ),
      ),
    );
  });

  it("a zone is needed exactly when the ingress publishes names", () => {
    assert.ok(
      hostIssues(
        thisMachine({
          ingress: {
            provider: "cloudflare-tunnel",
            accountId: "0123456789abcdef0123456789abcdef",
          },
          dns: { provider: "cloudflare" },
        }),
      ).some((x) =>
        /^dns\.zones: `ingress\.provider: cloudflare-tunnel` publishes names/.test(
          x,
        ),
      ),
    );
    assert.deepEqual(
      hostIssues(
        thisMachine({
          ingress: {
            provider: "cloudflare-tunnel",
            accountId: "0123456789abcdef0123456789abcdef",
          },
          dns: { provider: "cloudflare", zones: ["acme.example"] },
        }),
      ),
      [],
    );
  });

  it("names its pods under `localhost`, which needs no record, and nobody else may", () => {
    const named = HostSpecSchema.safeParse(
      thisMachine({ dns: { provider: "manual", zones: ["localhost"] } }),
    );
    assert.deepEqual(named.error?.issues ?? [], []);
    assert.deepEqual(manualDnsRecords(named.data!, "127.0.0.1"), []);
    assert.ok(
      hostIssues(
        thisMachine({
          transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
          machine: { provider: "existing", firewall: { ssh: true } },
          dns: { provider: "manual", zones: ["localhost"] },
        }),
      ).some((x) => /^dns\.zones: .*only a host that is this machine/.test(x)),
    );
    const got = hostIssues(
      thisMachine({
        ingress: {
          provider: "cloudflare-tunnel",
          accountId: "0123456789abcdef0123456789abcdef",
        },
        dns: { provider: "cloudflare", zones: ["localhost"] },
      }),
    );
    assert.ok(
      got.some((x) => /^ingress\.provider: .*would publish its names/.test(x)),
    );
    assert.ok(got.some((x) => /^dns\.provider: .*no record to write/.test(x)));
    assert.ok(
      hostIssues(
        thisMachine({
          dns: { provider: "manual", zones: ["localhost", "acme.example"] },
        }),
      ).some((x) => /^dns\.zones: .*the host's only zone/.test(x)),
    );
  });

  it("`validate` notes that the profile has not run live", () => {
    const notes = experimentalHostNotes(HostSpecSchema.parse(thisMachine()));
    assert.ok(notes.join("\n").includes("`machine.provider: existing`"));
    assert.ok(notes.join("\n").includes("`transport.provider: local`"));
  });
});
