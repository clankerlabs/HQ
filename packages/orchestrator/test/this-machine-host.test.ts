import * as os from "node:os";
import * as path from "node:path";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { machineProvider } from "../src/providers/machine/index.js";
import { localHostDir } from "../src/providers/machine/this-machine.js";
import { manualDnsRecords } from "../src/init-host.js";
import { accessProvider } from "../src/providers/access/index.js";
import { experimentalHostNotes } from "../src/experimental.js";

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
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    ...over,
  }) as HostSpecInput;

const issues = (input: HostSpecInput) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

describe("a host that is this machine", () => {
  it("validates with no dns block, no address, no key and no account", () => {
    const r = HostSpecSchema.safeParse(thisMachine());
    expect(r.error?.issues ?? []).toEqual([]);
    const spec = r.data!;
    expect(spec.dns).toMatchObject({ provider: "manual", zones: [] });
    expect(spec.transport.local).toBeUndefined();
    expect(spec.transport.provider).toBe("local");
    const machine = machineProvider(spec);
    expect(machine.createsServer).toBe(false);
    expect(machine.ownsFirewall).toBe(false);
    expect(machine.ownsMachine).toBe(false);
    expect(machine.staticAddress(spec)).toBe("127.0.0.1");
    expect(machine.preflightSecrets(spec)).toEqual([]);
    expect(machine.sshUser(spec)).toBe(os.userInfo().username);
    expect(accessProvider(spec).privateNetwork).toBe(false);
    expect(accessProvider(spec).preflightSecrets(spec)).toEqual([]);
  });

  it("runs its scripts as root only when the spec says so", () => {
    const spec = HostSpecSchema.parse(
      thisMachine({
        transport: { provider: "local", local: { runAs: "root" } },
      }),
    );
    expect(machineProvider(spec).sshUser(spec)).toBe("root");
  });

  it("knows what the machine holds without being told", () => {
    const spec = HostSpecSchema.parse(thisMachine());
    const cap = machineProvider(spec).capacity(spec);
    expect(cap?.label).toBe("this machine");
    expect(cap?.size.cpus).toBe(os.cpus().length);
  });

  it("refuses every key that would open a port or change a firewall, naming the rule", () => {
    for (const [key, value] of [
      ["ssh", true],
      ["web", true],
      ["host", true],
      ["mosh", true],
    ] as const) {
      const found = issues(
        thisMachine({
          machine: { provider: "existing", firewall: { [key]: value } },
        }),
      );
      expect(found).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^machine\\.firewall\\.${key}: .*the engine owns none and leaves this machine's own alone`,
          ),
        ),
      );
    }
  });

  it("refuses an ingress that serves the web from this machine's own ports, and a removed access", () => {
    expect(
      issues(
        thisMachine({
          ingress: { provider: "direct", tls: { email: "a@b.example" } },
          dns: { provider: "manual", zones: ["acme.example"] },
          machine: { provider: "existing", firewall: { web: true } },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^ingress\.provider: .*opens no port/),
    );
    expect(
      issues(
        thisMachine({
          access: { provider: "local" },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^access\.provider: `access\.provider: local` is gone: .*`transport\.provider` \(`local`\)/,
      ),
    );
  });

  it("does not join someone's own machine to a tailnet", () => {
    expect(
      issues(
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
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^access\.provider: .*does not join it to a tailnet/,
      ),
    );
  });

  it("keeps the host's files in one folder of the user's, or /opt/factory as root", () => {
    const spec = HostSpecSchema.parse(thisMachine());
    const dir = machineProvider(spec).hostDir(spec);
    expect(dir.endsWith("/hq/hosts/local")).toBe(true);
    expect(
      localHostDir(spec, { XDG_DATA_HOME: "/data/me" }, () => "/home/me"),
    ).toBe("/data/me/hq/hosts/local");
    expect(localHostDir(spec, {}, () => "/home/me")).toBe(
      path.join("/home/me", ".local", "share", "hq", "hosts", "local"),
    );
    expect(() => localHostDir(spec, {}, () => "/home/my name")).toThrow(
      /set XDG_DATA_HOME to such a folder, or transport\.local\.runAs: root/,
    );
    const root = HostSpecSchema.parse(
      thisMachine({
        transport: { provider: "local", local: { runAs: "root" } },
      }),
    );
    expect(machineProvider(root).hostDir(root)).toBe("/opt/factory");
  });

  it("leaves the container engine's settings alone", () => {
    expect(
      issues(thisMachine({ security: { userns: "remap" } })),
    ).toContainEqual(
      expect.stringMatching(/^security\.userns: .*the machine owner's/),
    );
  });

  it("`transport.local` belongs to the local transport, and this machine is never created", () => {
    expect(
      issues(
        thisMachine({
          transport: {
            provider: "ssh",
            ssh: { address: "203.0.113.7" },
            local: { runAs: "root" },
          },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^transport\.local: .*belongs to `transport\.provider: local`/,
      ),
    );
    expect(
      issues(thisMachine({ machine: { provider: "hetzner" } })),
    ).toContainEqual(
      expect.stringMatching(
        /^machine\.provider: `transport\.provider: local` is the machine the engine runs on/,
      ),
    );
  });

  it("a zone is needed exactly when the ingress publishes names", () => {
    expect(
      issues(
        thisMachine({
          ingress: {
            provider: "cloudflare-tunnel",
            accountId: "0123456789abcdef0123456789abcdef",
          },
          dns: { provider: "cloudflare" },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^dns\.zones: `ingress\.provider: cloudflare-tunnel` publishes names/,
      ),
    );
    expect(
      issues(
        thisMachine({
          ingress: {
            provider: "cloudflare-tunnel",
            accountId: "0123456789abcdef0123456789abcdef",
          },
          dns: { provider: "cloudflare", zones: ["acme.example"] },
        }),
      ),
    ).toEqual([]);
  });

  it("names its pods under `localhost`, which needs no record, and nobody else may", () => {
    const named = HostSpecSchema.safeParse(
      thisMachine({ dns: { provider: "manual", zones: ["localhost"] } }),
    );
    expect(named.error?.issues ?? []).toEqual([]);
    expect(manualDnsRecords(named.data!, "127.0.0.1")).toEqual([]);
    expect(
      issues(
        thisMachine({
          transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
          machine: { provider: "existing", firewall: { ssh: true } },
          dns: { provider: "manual", zones: ["localhost"] },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^dns\.zones: .*only a host that is this machine/),
    );
    expect(
      issues(
        thisMachine({
          ingress: {
            provider: "cloudflare-tunnel",
            accountId: "0123456789abcdef0123456789abcdef",
          },
          dns: { provider: "cloudflare", zones: ["localhost"] },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ingress\.provider: .*would publish its names/),
        expect.stringMatching(/^dns\.provider: .*no record to write/),
      ]),
    );
    expect(
      issues(
        thisMachine({
          dns: { provider: "manual", zones: ["localhost", "acme.example"] },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^dns\.zones: .*the host's only zone/),
    );
  });

  it("`validate` notes that the profile has not run live", () => {
    const notes = experimentalHostNotes(HostSpecSchema.parse(thisMachine()));
    expect(notes.join("\n")).toContain("`machine.provider: existing`");
    expect(notes.join("\n")).toContain("`transport.provider: local`");
  });
});
