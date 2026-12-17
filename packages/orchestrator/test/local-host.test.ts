import * as os from "node:os";
import * as path from "node:path";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { computeProvider } from "../src/providers/compute/index.js";
import { localHostDir } from "../src/providers/compute/local.js";
import { manualDnsRecords } from "../src/init-host.js";
import { accessProvider } from "../src/providers/access/index.js";
import { experimentalHostNotes } from "../src/experimental.js";

/**
 * `compute.provider: local`: a host that is the machine the engine runs on. The acceptance of the
 * schema: such a spec needs no zone, no address, no key and no account; every key that would change
 * a firewall, open a port or rewrite the container engine's settings is refused with the rule in
 * the message; and the access the owner has at the machine (`local`) belongs to it alone.
 */
const here = (over: Record<string, unknown> = {}): HostSpecInput =>
  ({
    id: "here",
    namePrefix: "here",
    compute: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "local" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "local" } },
    ...over,
  }) as HostSpecInput;

const issues = (input: HostSpecInput) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

describe("a host that is this machine", () => {
  it("validates with no dns block, no address, no key and no account", () => {
    const r = HostSpecSchema.safeParse(here());
    expect(r.error?.issues ?? []).toEqual([]);
    const spec = r.data!;
    expect(spec.dns).toMatchObject({ provider: "manual", zones: [] });
    expect(spec.compute.local).toBeUndefined();
    const compute = computeProvider(spec);
    expect(compute.transport).toBe("local");
    expect(compute.createsServer).toBe(false);
    expect(compute.ownsFirewall).toBe(false);
    expect(compute.ownsMachine).toBe(false);
    expect(compute.staticAddress(spec)).toBe("127.0.0.1");
    expect(compute.preflightSecrets(spec)).toEqual([]);
    expect(compute.sshUser(spec)).toBe(os.userInfo().username);
    expect(accessProvider(spec).privateNetwork).toBe(false);
    expect(accessProvider(spec).preflightSecrets(spec)).toEqual([]);
  });

  it("runs its scripts as root only when the spec says so", () => {
    const spec = HostSpecSchema.parse(
      here({ compute: { provider: "local", local: { runAs: "root" } } }),
    );
    expect(computeProvider(spec).sshUser(spec)).toBe("root");
  });

  it("knows what the machine holds without being told", () => {
    const spec = HostSpecSchema.parse(here());
    const cap = computeProvider(spec).capacity(spec);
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
        here({
          compute: { provider: "local", firewall: { [key]: value } },
        }),
      );
      expect(found).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^compute\\.firewall\\.${key}: .*the engine owns none and leaves this machine's own alone`,
          ),
        ),
      );
    }
  });

  it("refuses an ingress that serves the web from this machine's own ports, and ssh-direct", () => {
    expect(
      issues(
        here({
          ingress: { provider: "direct", tls: { email: "a@b.example" } },
          dns: { provider: "manual", zones: ["acme.example"] },
          compute: { provider: "local", firewall: { web: true } },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^ingress\.provider: .*opens no port/),
    );
    expect(
      issues(
        here({
          access: { provider: "ssh-direct" },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^access\.provider: .*`ssh-direct` needs a public one/,
      ),
    );
  });

  it("does not join someone's own machine to a tailnet", () => {
    expect(
      issues(
        here({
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
    const spec = HostSpecSchema.parse(here());
    const dir = computeProvider(spec).hostDir(spec);
    expect(dir.endsWith("/hq/hosts/here")).toBe(true);
    expect(
      localHostDir(spec, { XDG_DATA_HOME: "/data/me" }, () => "/home/me"),
    ).toBe("/data/me/hq/hosts/here");
    expect(localHostDir(spec, {}, () => "/home/me")).toBe(
      path.join("/home/me", ".local", "share", "hq", "hosts", "here"),
    );
    expect(() => localHostDir(spec, {}, () => "/home/my name")).toThrow(
      /set XDG_DATA_HOME to such a folder, or compute\.local\.runAs: root/,
    );
    const root = HostSpecSchema.parse(
      here({ compute: { provider: "local", local: { runAs: "root" } } }),
    );
    expect(computeProvider(root).hostDir(root)).toBe("/opt/factory");
  });

  it("leaves the container engine's settings alone", () => {
    expect(issues(here({ security: { userns: "remap" } }))).toContainEqual(
      expect.stringMatching(/^security\.userns: .*the machine owner's/),
    );
  });

  it("`access: local` belongs to a local host, and `compute.local` to the local provider", () => {
    const server = {
      compute: {
        provider: "existing-host",
        existingHost: { address: "203.0.113.7" },
      },
    };
    expect(issues(here({ ...server }))).toContainEqual(
      expect.stringMatching(
        /^access\.provider: .*needs `compute\.provider: local`/,
      ),
    );
    expect(
      issues(
        here({
          compute: {
            provider: "existing-host",
            existingHost: { address: "203.0.113.7" },
            local: { runAs: "root" },
          },
          access: { provider: "tailscale", tailscale: { tag: "tag:dev" } },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(
        /^compute\.local: .*belongs to `compute\.provider: local`/,
      ),
    );
  });

  it("a zone is needed exactly when the ingress publishes names", () => {
    expect(
      issues(
        here({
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
        here({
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
      here({ dns: { provider: "manual", zones: ["localhost"] } }),
    );
    expect(named.error?.issues ?? []).toEqual([]);
    expect(manualDnsRecords(named.data!, "127.0.0.1")).toEqual([]);
    expect(
      issues(
        here({
          compute: {
            provider: "existing-host",
            existingHost: { address: "203.0.113.7" },
          },
          access: { provider: "ssh-direct" },
          dns: { provider: "manual", zones: ["localhost"] },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^dns\.zones: .*only a host that is this machine/),
    );
    expect(
      issues(
        here({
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
        here({
          dns: { provider: "manual", zones: ["localhost", "acme.example"] },
        }),
      ),
    ).toContainEqual(
      expect.stringMatching(/^dns\.zones: .*the host's only zone/),
    );
  });

  it("`validate` notes that the profile has not run live", () => {
    const notes = experimentalHostNotes(HostSpecSchema.parse(here()));
    expect(notes.join("\n")).toContain("`compute.provider: local`");
    expect(notes.join("\n")).toContain("`access.provider: local`");
  });
});
