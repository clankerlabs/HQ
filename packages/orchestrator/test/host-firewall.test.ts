import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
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
} from "../src/host/host-firewall.ts";
import { inboundRules } from "../src/providers/machine/firewall.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { freshSpec } from "./helpers/specs.ts";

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
    assert.equal(hostFirewallEnabled(freshSpec()), true);
    assert.equal(hostFirewallEnabled(existing), false);
    const on = structuredClone(existing);
    on.machine.firewall.host = true;
    assert.equal(hostFirewallEnabled(on), true);
    const off = freshSpec();
    off.machine.firewall.host = false;
    assert.equal(hostFirewallEnabled(off), false);
  });
});

describe("renderHostNft", () => {
  it("drops inbound by default and lets in only the tailnet's ssh, replies, ping and WireGuard", () => {
    const t = renderHostNft(freshSpec());
    assert.ok(
      t.includes("type filter hook input priority -10; policy drop;"),
      t,
    );
    assert.ok(t.includes('iifname "tailscale0" tcp dport 22 accept'), t);
    assert.ok(t.includes("ct state established,related accept"), t);
    assert.ok(t.includes("udp dport 41641 accept"), t);
    // Nothing from the world: none of the cloud firewall's optional lines.
    assert.doesNotMatch(t, /^\s+tcp dport (22|80|443) accept # (SSH|Web)/m);
    assert.ok(!t.includes("Mosh"), t);
    // The table replaces itself in one transaction (create-if-absent, delete, define).
    assert.deepEqual(t.split("\n").slice(1, 4), [
      "table inet orchestrator_host",
      "delete table inet orchestrator_host",
      "table inet orchestrator_host {",
    ]);
  });

  it("keeps a container from the host's ssh on any local address and from the host's own tailnet identity", () => {
    const t = renderHostNft(freshSpec());
    assert.match(
      t,
      /iifname \{ "docker0", "br-\*" \} meta l4proto tcp fib daddr type local tcp dport 22 reject/,
    );
    // Nothing from a bridge is accepted by input: the explicit drop precedes every accept for other interfaces.
    assert.ok(
      t.indexOf('iifname { "docker0", "br-*" } drop') <
        t.indexOf('iifname "tailscale0" tcp dport 22 accept'),
    );
    for (const l of [
      'oifname "tailscale0" drop',
      "ip daddr 100.64.0.0/10 drop",
      "ip6 daddr fd7a:115c:a1e0::/48 drop",
    ])
      assert.ok(t.includes(l), t);
  });

  it("keeps a container from the cloud's metadata address, which answers as the server; the host's own requests are never forwarded", () => {
    const t = renderHostNft(freshSpec());
    const forward = t.slice(t.indexOf("chain forward {"));
    assert.ok(
      forward.includes(
        'iifname { "docker0", "br-*" } ip daddr 169.254.0.0/16 drop',
      ),
      forward,
    );
    assert.ok(
      forward.includes(
        'iifname { "docker0", "br-*" } ip6 daddr fd00:ec2::254 drop',
      ),
      forward,
    );
    // Only in forward: nothing in input or output names the address.
    assert.ok(!t.slice(0, t.indexOf("chain forward {")).includes("169.254"));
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
    assert.equal(lines.length, 4);
    for (const r of lines)
      assert.ok(
        t.includes(`${r.protocol} dport ${r.port} accept # ${r.description}`),
        t,
      );
    // The bootstrap-only opening is never part of the table: it is loaded over the tailnet.
    const closed = renderHostNft(freshSpec());
    assert.ok(!closed.includes("bootstrap"), closed);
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
      const dir = tempDir("host-nft-");
      const open = freshSpec();
      open.machine.firewall.ssh = true;
      open.machine.firewall.web = true;
      for (const [name, spec] of [
        ["closed", freshSpec()],
        ["open", open],
      ] as const) {
        const f = path.join(dir, `${name}.nft`);
        fs.writeFileSync(f, renderHostNft(spec));
        assert.doesNotThrow(() =>
          execFileSync("nft", ["-c", "-f", f], { stdio: "pipe" }),
        );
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
    const dir = tempDir("host-fw-");
    for (const [n, s] of [
      ["apply", section],
      ["remove", renderHostFirewallSection({ remove: true }, "X")],
    ] as const) {
      const f = path.join(dir, `${n}.sh`);
      fs.writeFileSync(f, `set -euo pipefail\n${s}`);
      assert.doesNotThrow(() => execFileSync("bash", ["-n", f]));
    }
  });

  it("orders its steps so a mistake cannot lock the host: sshd checked, rules syntax-checked, rollback armed, THEN the table loaded", () => {
    const at = (needle: string) => {
      const i = section.indexOf(needle);
      assert.ok(i > -1);
      return i;
    };
    assert.ok(at("sshd -t") < at("nft -c -f"));
    assert.ok(at("nft -c -f") < at("systemd-run"));
    // The load is the indented `nft -f` of the else branch (the unit's ExecStart is not it).
    const load = at("\n  nft -f /etc/orchestrator/host.nft\n");
    assert.ok(at("systemd-run") < load);
    assert.ok(load < at('echo "host-firewall=armed"'));
    // The rollback is five minutes and takes the persisted copy out with the table.
    assert.ok(section.includes("--on-active=300"), section);
    assert.match(
      section,
      /nft delete table inet orchestrator_host 2>\/dev\/null; rm -f \/etc\/orchestrator\/host\.nft/,
    );
    // Our table is not the distribution's service: that one is never touched.
    assert.doesNotMatch(
      section,
      /nftables\.service|systemctl (restart|reload|stop) nftables/,
    );
  });

  it("is a no-op on a host whose table already equals the rules, and persists across reboots only through the confirm", () => {
    assert.ok(section.includes('echo "host-firewall=unchanged"'), section);
    assert.match(
      section,
      /cmp -s \/etc\/orchestrator\/host\.nft\.new \/etc\/orchestrator\/host\.nft/,
    );
    assert.ok(
      HOST_FIREWALL_CONFIRM_SCRIPT.includes(
        "systemctl stop orchestrator-firewall-rollback.timer",
      ),
      HOST_FIREWALL_CONFIRM_SCRIPT,
    );
    assert.ok(
      HOST_FIREWALL_CONFIRM_SCRIPT.includes(
        "systemctl enable orchestrator-host-firewall.service",
      ),
      HOST_FIREWALL_CONFIRM_SCRIPT,
    );
    // The confirm checks the table is really loaded before it cancels anything.
    assert.ok(
      HOST_FIREWALL_CONFIRM_SCRIPT.indexOf("nft list table") <
        HOST_FIREWALL_CONFIRM_SCRIPT.indexOf("systemctl stop"),
    );
  });

  it("refuses rules that would end its heredoc", () => {
    assert.throws(
      () =>
        renderHostFirewallSection(
          { apply: "x\nFACTORY_FILE_EOF\ny" },
          "FACTORY_FILE_EOF",
        ),
      { message: /heredoc delimiter/ },
    );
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
      assert.ok(HOST_SSHD_CONF.includes(l), HOST_SSHD_CONF);
    // sshd keeps the FIRST value of a keyword; 00- is read before 50-cloud-init.conf.
    assert.ok(
      section.includes("/etc/ssh/sshd_config.d/00-orchestrator.conf"),
      section,
    );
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
    assert.equal(parseHostFirewall("x\nhost-firewall=armed\ny"), "armed");
    assert.equal(parseHostFirewall("host-firewall=unchanged"), "unchanged");
    assert.equal(parseHostFirewall("host-firewall=removed"), "removed");
    assert.equal(parseHostFirewall(""), "none");
    assert.equal(parseHostFirewall("host-firewall=armedish"), "none");
  });

  it("confirms a loaded table over a fresh run, and touches the host for nothing else", async () => {
    const a = mk(async () => "host-firewall=confirmed\n");
    assert.equal(await settleHostFirewall("armed", a.c), "confirmed");
    assert.deepEqual(a.runs, [HOST_FIREWALL_CONFIRM_SCRIPT]);
    for (const [report, want] of [
      ["unchanged", "confirmed"],
      ["removed", "off"],
      ["none", "untouched"],
    ] as const) {
      const b = mk(async () => "");
      assert.equal(await settleHostFirewall(report, b.c), want);
      assert.deepEqual(b.runs, []);
    }
  });

  it("a confirmation that fails, or answers wrongly, is an error that says the timer is still running", async () => {
    const down = mk(async () => {
      throw new Error("ssh: timed out");
    });
    await assert.rejects(
      settleHostFirewall("armed", down.c),
      HostFirewallError,
    );
    await assert.rejects(settleHostFirewall("armed", down.c), {
      message: /ssh: timed out.*rollback timer is still running/s,
    });
    const odd = mk(async () => "something else");
    await assert.rejects(settleHostFirewall("armed", odd.c), {
      message: /did not report the table confirmed/,
    });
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
    const dir = tempDir("host-probe-");
    const f = path.join(dir, "probe.sh");
    fs.writeFileSync(f, HOST_PROBE_SCRIPT);
    assert.doesNotThrow(() => execFileSync("bash", ["-n", f]));
    assert.ok(HOST_PROBE_SCRIPT.includes("--cap-drop ALL"), HOST_PROBE_SCRIPT);
    assert.ok(HOST_PROBE_SCRIPT.includes("--read-only"), HOST_PROBE_SCRIPT);
    assert.ok(
      HOST_PROBE_SCRIPT.includes("trap cleanup EXIT"),
      HOST_PROBE_SCRIPT,
    );
    for (const t of [
      'try bridge "$GW" 22',
      'try tailnet "$TSIP" 22',
      'try public "$PUBIP" 22',
      "try metadata 169.254.169.254 80",
    ])
      assert.ok(HOST_PROBE_SCRIPT.includes(t), HOST_PROBE_SCRIPT);
  });

  it("passes when every address refuses, and says what it tried", async () => {
    const a = run(clean);
    assert.equal(await probeHostFirewall(a.c), "proved");
    assert.ok(
      a.logs
        .join("\n")
        .includes(
          "proved from a container (refused: bridge, tailnet, public, metadata)",
        ),
    );
  });

  for (const what of ["bridge", "tailnet", "public", "metadata"])
    it(`fails the converge when ${what} opens`, async () => {
      const out = clean.replace(`${what}:refused`, `${what}:reachable`);
      await assert.rejects(probeHostFirewall(run(out).c), {
        message: new RegExp(`host's own address \\(${what}\\)`),
      });
    });

  it("a probe with no tool, or one that never finished, proves nothing and fails; no router to borrow an image from is said, not hidden", async () => {
    await assert.rejects(
      probeHostFirewall(run("host-probe=tool:missing\n").c),
      { message: /no `nc`/ },
    );
    await assert.rejects(
      probeHostFirewall(run("host-probe=bridge:refused\n").c),
      { message: /did not finish/ },
    );
    const none = run("host-probe=skipped\n");
    assert.equal(await probeHostFirewall(none.c), "skipped");
    assert.ok(none.logs.join("\n").includes("was not tested from a container"));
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
    assert.equal(refused.success, false);
    assert.ok(JSON.stringify(refused.error?.issues).includes("sshFrom"));
    base.machine.firewall.host = true;
    assert.equal(HostSpecSchema.safeParse(base).success, true);
  });

  const open = () => {
    const spec = structuredClone(existing);
    spec.machine.firewall.ssh = true;
    return spec;
  };
  const ssh = (spec: ReturnType<typeof open>) =>
    inboundRules(spec, false).find((r) => r.port === "22")!;

  it("is anyone without a range, and exactly the listed ranges with one, in the cloud's rules", () => {
    assert.deepEqual(ssh(open()).sourceIps, ["0.0.0.0/0", "::/0"]);
    const narrowed = open();
    narrowed.machine.firewall.sshFrom = ["203.0.113.0/24", "2001:db8::/32"];
    assert.deepEqual(ssh(narrowed).sourceIps, [
      "203.0.113.0/24",
      "2001:db8::/32",
    ]);
  });

  it("stays open to anyone for the one bootstrap converge that joins the tailnet", () => {
    const spec = freshSpec();
    spec.machine.firewall.sshFrom = ["203.0.113.0/24"];
    assert.deepEqual(
      inboundRules(spec, true).find((r) => r.port === "22")!.sourceIps,
      ["0.0.0.0/0", "::/0"],
    );
  });

  it("is the same list in the host's own table, one match per address family", () => {
    const spec = open();
    spec.machine.firewall.host = true;
    spec.machine.firewall.sshFrom = ["203.0.113.0/24", "2001:db8::/32"];
    const t = renderHostNft(spec);
    assert.ok(t.includes("ip saddr { 203.0.113.0/24 } tcp dport 22 accept"), t);
    assert.ok(t.includes("ip6 saddr { 2001:db8::/32 } tcp dport 22 accept"), t);
    // One family open never widens the other.
    const half = open();
    half.machine.firewall.host = true;
    half.machine.firewall.sshFrom = ["::/0"];
    assert.ok(
      renderHostNft(half).includes("meta nfproto ipv6 tcp dport 22 accept"),
    );
    assert.ok(!renderHostNft(half).includes("meta nfproto ipv4 tcp dport 22"));
    // Without a range the line has no source match at all.
    const anyone = open();
    anyone.machine.firewall.host = true;
    assert.match(renderHostNft(anyone), /^\s+tcp dport 22 accept # SSH/m);
  });
});
