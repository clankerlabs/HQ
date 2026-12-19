import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  HOST_FIREWALL_CONFIRM_SCRIPT,
  HOST_PROBE_SCRIPT,
  HOST_SSHD_CONF,
  HostFirewallError,
  hostFirewallEnabled,
  parseHostFirewall,
  probeHostFirewall,
  renderHostFirewallSection,
  renderHostNft,
  settleHostFirewall,
} from "../src/host/host-firewall.js";
import { inboundRules } from "../src/providers/machine/firewall.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { freshSpec } from "./helpers/specs.js";

const existing = freshSpec({
  machine: { provider: "existing" },
  runtime: "compose",
  transport: {
    provider: "ssh",
    ssh: { address: "198.51.100.7", user: "ubuntu" },
  },
  ingress: { provider: "none" },
} as never);

describe("hostFirewallEnabled", () => {
  it("is on for a host the engine firewalls and reaches over the tailnet, off for an existing host, and the spec's word wins either way", () => {
    expect(hostFirewallEnabled(freshSpec())).toBe(true);
    expect(hostFirewallEnabled(existing)).toBe(false);
    const on = structuredClone(existing);
    on.machine.firewall.host = true;
    expect(hostFirewallEnabled(on)).toBe(true);
    const off = freshSpec();
    off.machine.firewall.host = false;
    expect(hostFirewallEnabled(off)).toBe(false);
  });
});

describe("renderHostNft", () => {
  it("drops inbound by default and lets in only the tailnet's ssh, replies, ping and WireGuard", () => {
    const t = renderHostNft(freshSpec());
    expect(t).toContain("type filter hook input priority -10; policy drop;");
    expect(t).toContain('iifname "tailscale0" tcp dport 22 accept');
    expect(t).toContain("ct state established,related accept");
    expect(t).toContain("udp dport 41641 accept");
    // Nothing from the world: none of the cloud firewall's optional lines.
    expect(t).not.toMatch(/^\s+tcp dport (22|80|443) accept # (SSH|Web)/m);
    expect(t).not.toContain("Mosh");
    // The table replaces itself in one transaction (create-if-absent, delete, define).
    expect(t.split("\n").slice(1, 4)).toEqual([
      "table inet orchestrator_host",
      "delete table inet orchestrator_host",
      "table inet orchestrator_host {",
    ]);
  });

  it("keeps a container from the host's ssh on any local address and from the host's own tailnet identity", () => {
    const t = renderHostNft(freshSpec());
    expect(t).toMatch(
      /iifname \{ "docker0", "br-\*" \} meta l4proto tcp fib daddr type local tcp dport 22 reject/,
    );
    // Nothing from a bridge is accepted by input: the explicit drop precedes every accept for other interfaces.
    expect(t.indexOf('iifname { "docker0", "br-*" } drop')).toBeLessThan(
      t.indexOf('iifname "tailscale0" tcp dport 22 accept'),
    );
    for (const l of [
      'oifname "tailscale0" drop',
      "ip daddr 100.64.0.0/10 drop",
      "ip6 daddr fd7a:115c:a1e0::/48 drop",
    ])
      expect(t).toContain(l);
  });

  it("keeps a container from the cloud's metadata address, which answers as the server; the host's own requests are never forwarded", () => {
    const t = renderHostNft(freshSpec());
    const forward = t.slice(t.indexOf("chain forward {"));
    expect(forward).toContain(
      'iifname { "docker0", "br-*" } ip daddr 169.254.0.0/16 drop',
    );
    expect(forward).toContain(
      'iifname { "docker0", "br-*" } ip6 daddr fd00:ec2::254 drop',
    );
    // Only in forward: nothing in input or output names the address.
    expect(t.slice(0, t.indexOf("chain forward {"))).not.toContain("169.254");
  });

  it("opens to the world exactly what the cloud firewall opens: the SAME list, so they cannot disagree", () => {
    const spec = freshSpec();
    spec.machine.firewall.ssh = true;
    spec.machine.firewall.mosh = true;
    spec.machine.firewall.web = true;
    const t = renderHostNft(spec);
    const lines = inboundRules(spec, false).filter(
      (r) => r.protocol !== "icmp",
    );
    expect(lines.length).toBe(4);
    for (const r of lines)
      expect(t).toContain(
        `${r.protocol} dport ${r.port} accept # ${r.description}`,
      );
    // The bootstrap-only opening is never part of the table: it is loaded over the tailnet.
    const closed = renderHostNft(freshSpec());
    expect(closed).not.toContain("bootstrap");
  });

  const haveNft = (() => {
    try {
      const f = path.join(os.tmpdir(), "host-nft-probe.nft");
      fs.writeFileSync(f, "table inet probe_only\n");
      const r = spawnSync("nft", ["-c", "-f", f], { encoding: "utf8" });
      return r.status === 0;
    } catch {
      return false;
    }
  })();
  (haveNft ? it : it.skip)(
    "is accepted by the real nftables parser (nft -c), with and without the public lines",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-nft-"));
      const open = freshSpec();
      open.machine.firewall.ssh = true;
      open.machine.firewall.web = true;
      for (const [name, spec] of [
        ["closed", freshSpec()],
        ["open", open],
      ] as const) {
        const f = path.join(dir, `${name}.nft`);
        fs.writeFileSync(f, renderHostNft(spec));
        expect(() =>
          execFileSync("nft", ["-c", "-f", f], { stdio: "pipe" }),
        ).not.toThrow();
      }
    },
  );
});

describe("renderHostFirewallSection", () => {
  const section = renderHostFirewallSection(
    { apply: renderHostNft(freshSpec()) },
    "FACTORY_FILE_EOF",
  );

  it("is valid shell", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-fw-"));
    for (const [n, s] of [
      ["apply", section],
      ["remove", renderHostFirewallSection({ remove: true }, "X")],
    ] as const) {
      const f = path.join(dir, `${n}.sh`);
      fs.writeFileSync(f, `set -euo pipefail\n${s}`);
      expect(() => execFileSync("bash", ["-n", f])).not.toThrow();
    }
  });

  it("orders its steps so a mistake cannot lock the host: sshd checked, rules syntax-checked, rollback armed, THEN the table loaded", () => {
    const at = (needle: string) => {
      const i = section.indexOf(needle);
      expect(i).toBeGreaterThan(-1);
      return i;
    };
    expect(at("sshd -t")).toBeLessThan(at("nft -c -f"));
    expect(at("nft -c -f")).toBeLessThan(at("systemd-run"));
    // The load is the indented `nft -f` of the else branch (the unit's ExecStart is not it).
    const load = at("\n  nft -f /etc/orchestrator/host.nft\n");
    expect(at("systemd-run")).toBeLessThan(load);
    expect(load).toBeLessThan(at('echo "host-firewall=armed"'));
    // The rollback is five minutes and takes the persisted copy out with the table.
    expect(section).toContain("--on-active=300");
    expect(section).toMatch(
      /nft delete table inet orchestrator_host 2>\/dev\/null; rm -f \/etc\/orchestrator\/host\.nft/,
    );
    // Our table is not the distribution's service: that one is never touched.
    expect(section).not.toMatch(
      /nftables\.service|systemctl (restart|reload|stop) nftables/,
    );
  });

  it("is a no-op on a host whose table already equals the rules, and persists across reboots only through the confirm", () => {
    expect(section).toContain('echo "host-firewall=unchanged"');
    expect(section).toMatch(
      /cmp -s \/etc\/orchestrator\/host\.nft\.new \/etc\/orchestrator\/host\.nft/,
    );
    expect(HOST_FIREWALL_CONFIRM_SCRIPT).toContain(
      "systemctl stop orchestrator-firewall-rollback.timer",
    );
    expect(HOST_FIREWALL_CONFIRM_SCRIPT).toContain(
      "systemctl enable orchestrator-host-firewall.service",
    );
    // The confirm checks the table is really loaded before it cancels anything.
    expect(HOST_FIREWALL_CONFIRM_SCRIPT.indexOf("nft list table")).toBeLessThan(
      HOST_FIREWALL_CONFIRM_SCRIPT.indexOf("systemctl stop"),
    );
  });

  it("refuses rules that would end its heredoc", () => {
    expect(() =>
      renderHostFirewallSection(
        { apply: "x\nFACTORY_FILE_EOF\ny" },
        "FACTORY_FILE_EOF",
      ),
    ).toThrow(/heredoc delimiter/);
  });

  it("the sshd drop-in is keys-only with no forwarding, and sorts BEFORE a cloud image's own", () => {
    for (const l of [
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitRootLogin prohibit-password",
      "AllowTcpForwarding no",
      "AllowAgentForwarding no",
      "PermitTunnel no",
    ])
      expect(HOST_SSHD_CONF).toContain(l);
    // sshd keeps the FIRST value of a keyword; 00- is read before 50-cloud-init.conf.
    expect(section).toContain("/etc/ssh/sshd_config.d/00-orchestrator.conf");
  });
});

describe("settleHostFirewall", () => {
  const target = { host: "100.64.0.9" } as never;
  const mk = (confirm: () => Promise<string>) => {
    const runs: string[] = [];
    return {
      runs,
      logs: [] as string[],
      c: {
        hostId: "dev-host",
        target,
        ssh: {
          run: async (_t: unknown, script: string) => {
            runs.push(script);
            return confirm();
          },
        },
        log: () => {},
      },
    };
  };

  it("parses what the converge prints", () => {
    expect(parseHostFirewall("x\nhost-firewall=armed\ny")).toBe("armed");
    expect(parseHostFirewall("host-firewall=unchanged")).toBe("unchanged");
    expect(parseHostFirewall("host-firewall=removed")).toBe("removed");
    expect(parseHostFirewall("")).toBe("none");
    expect(parseHostFirewall("host-firewall=armedish")).toBe("none");
  });

  it("confirms a loaded table over a fresh run, and touches the host for nothing else", async () => {
    const a = mk(async () => "host-firewall=confirmed\n");
    expect(await settleHostFirewall("armed", a.c)).toBe("confirmed");
    expect(a.runs).toEqual([HOST_FIREWALL_CONFIRM_SCRIPT]);
    for (const [report, want] of [
      ["unchanged", "confirmed"],
      ["removed", "off"],
      ["none", "untouched"],
    ] as const) {
      const b = mk(async () => "");
      expect(await settleHostFirewall(report, b.c)).toBe(want);
      expect(b.runs).toEqual([]);
    }
  });

  it("a confirmation that fails, or answers wrongly, is an error that says the timer is still running", async () => {
    const down = mk(async () => {
      throw new Error("ssh: timed out");
    });
    await expect(settleHostFirewall("armed", down.c)).rejects.toThrow(
      HostFirewallError,
    );
    await expect(settleHostFirewall("armed", down.c)).rejects.toThrow(
      /ssh: timed out.*rollback timer is still running/s,
    );
    const odd = mk(async () => "something else");
    await expect(settleHostFirewall("armed", odd.c)).rejects.toThrow(
      /did not report the table confirmed/,
    );
  });
});

describe("the host table, probed from a container", () => {
  const run = (answer: string) => {
    const logs: string[] = [];
    return {
      logs,
      c: {
        hostId: "dev-host",
        target: {} as never,
        ssh: { run: async () => answer },
        log: (l: string) => logs.push(l),
      },
    };
  };
  const clean =
    "host-probe=bridge:refused\nhost-probe=tailnet:refused\nhost-probe=public:refused\nhost-probe=metadata:refused\nhost-probe=done\n";

  it("is a script that parses, runs one dropped throwaway container per address and removes its network", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-probe-"));
    const f = path.join(dir, "probe.sh");
    fs.writeFileSync(f, HOST_PROBE_SCRIPT);
    expect(() => execFileSync("bash", ["-n", f])).not.toThrow();
    expect(HOST_PROBE_SCRIPT).toContain("--cap-drop ALL");
    expect(HOST_PROBE_SCRIPT).toContain("--read-only");
    expect(HOST_PROBE_SCRIPT).toContain("trap cleanup EXIT");
    for (const t of [
      'try bridge "$GW" 22',
      'try tailnet "$TSIP" 22',
      'try public "$PUBIP" 22',
      "try metadata 169.254.169.254 80",
    ])
      expect(HOST_PROBE_SCRIPT).toContain(t);
  });

  it("passes when every address refuses, and says what it tried", async () => {
    const a = run(clean);
    expect(await probeHostFirewall(a.c)).toBe("proved");
    expect(a.logs.join("\n")).toContain(
      "proved from a container (refused: bridge, tailnet, public, metadata)",
    );
  });

  it.each(["bridge", "tailnet", "public", "metadata"])(
    "fails the converge when %s opens",
    async (what) => {
      const out = clean.replace(`${what}:refused`, `${what}:reachable`);
      await expect(probeHostFirewall(run(out).c)).rejects.toThrow(
        new RegExp(`host's own address \\(${what}\\)`),
      );
    },
  );

  it("a probe with no tool, or one that never finished, proves nothing and fails; no router to borrow an image from is said, not hidden", async () => {
    await expect(
      probeHostFirewall(run("host-probe=tool:missing\n").c),
    ).rejects.toThrow(/no `nc`/);
    await expect(
      probeHostFirewall(run("host-probe=bridge:refused\n").c),
    ).rejects.toThrow(/did not finish/);
    const none = run("host-probe=skipped\n");
    expect(await probeHostFirewall(none.c)).toBe("skipped");
    expect(none.logs.join("\n")).toContain("was not tested from a container");
  });
});

describe("machine.firewall.sshFrom: who may open port 22", () => {
  it("on an existing host needs the host's own firewall, which is the only one holding it", () => {
    const base = structuredClone(existing);
    base.machine.firewall = {
      ssh: true,
      sshFrom: ["203.0.113.0/24"],
      mosh: false,
    };
    const refused = HostSpecSchema.safeParse(base);
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain("sshFrom");
    base.machine.firewall.host = true;
    expect(HostSpecSchema.safeParse(base).success).toBe(true);
  });

  const open = () => {
    const spec = structuredClone(existing);
    spec.machine.firewall.ssh = true;
    return spec;
  };
  const ssh = (spec: ReturnType<typeof open>) =>
    inboundRules(spec, false).find((r) => r.port === "22")!;

  it("is anyone without a range, and exactly the listed ranges with one, in the cloud's rules", () => {
    expect(ssh(open()).sourceIps).toEqual(["0.0.0.0/0", "::/0"]);
    const narrowed = open();
    narrowed.machine.firewall.sshFrom = ["203.0.113.0/24", "2001:db8::/32"];
    expect(ssh(narrowed).sourceIps).toEqual([
      "203.0.113.0/24",
      "2001:db8::/32",
    ]);
  });

  it("stays open to anyone for the one bootstrap converge that joins the tailnet", () => {
    const spec = freshSpec();
    spec.machine.firewall.sshFrom = ["203.0.113.0/24"];
    expect(
      inboundRules(spec, true).find((r) => r.port === "22")!.sourceIps,
    ).toEqual(["0.0.0.0/0", "::/0"]);
  });

  it("is the same list in the host's own table, one match per address family", () => {
    const spec = open();
    spec.machine.firewall.host = true;
    spec.machine.firewall.sshFrom = ["203.0.113.0/24", "2001:db8::/32"];
    const t = renderHostNft(spec);
    expect(t).toContain("ip saddr { 203.0.113.0/24 } tcp dport 22 accept");
    expect(t).toContain("ip6 saddr { 2001:db8::/32 } tcp dport 22 accept");
    // One family open never widens the other.
    const half = open();
    half.machine.firewall.host = true;
    half.machine.firewall.sshFrom = ["::/0"];
    expect(renderHostNft(half)).toContain(
      "meta nfproto ipv6 tcp dport 22 accept",
    );
    expect(renderHostNft(half)).not.toContain("meta nfproto ipv4 tcp dport 22");
    // Without a range the line has no source match at all.
    const anyone = open();
    anyone.machine.firewall.host = true;
    expect(renderHostNft(anyone)).toMatch(/^\s+tcp dport 22 accept # SSH/m);
  });
});
