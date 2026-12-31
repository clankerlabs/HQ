import type { HostSpec } from "../schema/host.ts";
import { inboundRules } from "../providers/machine/firewall.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { transition } from "@clankerlabs/common/core/lifecycle";
import { hostFirewallLifecycle } from "./host-firewall-lifecycle.ts";
import type { SshRunner, SshTarget } from "../transport/ssh.ts";
import { GATEWAY_CLUSTER_BRIDGE } from "./gateway.ts";
import { GATEWAY_CLUSTER_DEFAULT_PORT } from "../schema/gateway-config.ts";

/**
 * THE HOST'S OWN FIREWALL, the second layer behind the cloud's.
 *
 * The cloud firewall (providers/machine/firewall.ts) is the only inbound
 * barrier until this: it is outside the box, so it says nothing about what a
 * container on the box can reach, and a mistake in it exposes every listener.
 * This is a table of the host's own, `inet orchestrator_host`, separate from the
 * distribution's firewall service on purpose: stopping or reloading that
 * service flushes ITS rules, and a table of our own survives it (and the
 * tailnet's rules survive ours).
 *
 *  input   (policy drop): loopback, replies to what the host started, ICMP, the
 *          DHCP answer, tailnet traffic to ssh and WireGuard's own UDP port, and
 *          exactly the public lines the cloud firewall opens (the SAME list:
 *          `inboundRules`), so the two cannot disagree.
 *  forward (policy accept): a container never goes to the host's own tailnet
 *          device. Without this a container reaches the tailnet through the host,
 *          under the host's identity and the host's ACL tag. Nor to the cloud's
 *          metadata address, which answers as the server.
 *  forward (a cluster node, `gateway.cluster`): the gateway's own bridge may open the cluster
 *          port of the other nodes over the tailnet and nothing else may; and the cluster port
 *          the host publishes is answered only to the tailnet: a packet for it from the public
 *          interface, a pod's bridge or any other container is dropped.
 *  input   from a container bridge: nothing is accepted, so the host's ssh is
 *          unreachable from a container on ANY local address (the bridge gateway,
 *          the host's tailnet address, its public one): the drop is the default,
 *          and an explicit reject keeps the answer immediate.
 *
 * Loaded from the END of the converge (after everything that pulls an image or
 * restarts a service, so little time passes before the confirmation), under a
 * rollback timer: five minutes after the load a transient timer deletes the
 * table and its persisted copy, and the engine cancels the timer only once a
 * fresh ssh connection reaches the host with the table in force. A runner that
 * dies in between, or a rule that locks the host, therefore opens itself again.
 * The machine is host-firewall-lifecycle.ts.
 */
export const HOST_FIREWALL_TABLE = "orchestrator_host";
const HOST_FIREWALL_DIR = "/etc/orchestrator";
const HOST_FIREWALL_FILE = `${HOST_FIREWALL_DIR}/host.nft`;
export const HOST_FIREWALL_UNIT = "orchestrator-host-firewall.service";
const HOST_FIREWALL_ROLLBACK_UNIT = "orchestrator-firewall-rollback";
/** Seconds the rules stand before a missing confirmation takes them out. */
const HOST_FIREWALL_ROLLBACK_SECONDS = 300;
/** The tailnet's address ranges (IPv4 CGNAT, the IPv6 ULA prefix every tailnet uses). */
const TAILNET_V4 = "100.64.0.0/10";
const TAILNET_V6 = "fd7a:115c:a1e0::/48";
/** Where a cloud serves instance metadata: the IPv4 link-local block, and the IPv6 address the one cloud with a v6 endpoint uses. */
const METADATA_V4 = "169.254.0.0/16";
const METADATA_V6 = "fd00:ec2::254";
/** WireGuard's own port: direct connections between a peer and the host. */
const TAILSCALE_UDP_PORT = 41641;

/** Where the host's sshd drop-in lives. `00-` sorts first: sshd takes the FIRST value of a keyword, and a cloud image's own drop-in (`50-cloud-init.conf`) would otherwise win. */
const HOST_SSHD_DROPIN = "/etc/ssh/sshd_config.d/00-orchestrator.conf";

/**
 * Does this host get its own firewall table and sshd drop-in? The spec says
 * (`machine.firewall.host`); without a word, yes where the engine owns the
 * cloud firewall AND the host is reached over the tailnet (a host reached on
 * its public address needs more thought than a default: say
 * `machine.firewall.host: true` there, with `sshFrom` naming who may connect).
 */
export function hostFirewallEnabled(spec: HostSpec): boolean {
  const asked = spec.machine.firewall.host;
  if (asked !== undefined) return asked;
  return machineProvider(spec).ownsFirewall && usesPrivateNetwork(spec);
}

/** The sshd drop-in: keys only, no forwarding of any kind (the engine's own ssh uses none). */
export const HOST_SSHD_CONF = [
  "# Written by `orchestrator host converge`; edited there, not here.",
  "PasswordAuthentication no",
  "KbdInteractiveAuthentication no",
  "PermitRootLogin prohibit-password",
  "AllowAgentForwarding no",
  "AllowTcpForwarding no",
  "AllowStreamLocalForwarding no",
  "GatewayPorts no",
  "PermitTunnel no",
  "X11Forwarding no",
  "",
].join("\n");

/** What a rule's source ranges look like in nft: nothing for anyone, else one match per address family. */
function sourceMatches(sourceIps: string[]): string[] {
  const family = (ips: string[], anyone: string, match: string): string[] =>
    ips.length === 0
      ? []
      : ips.includes(anyone)
        ? [""]
        : [`${match} { ${ips.join(", ")} } `];
  const v4 = sourceIps.filter((s) => !s.includes(":"));
  const v6 = sourceIps.filter((s) => s.includes(":"));
  // Open to anyone in a family means no match for that family; one open family never widens the other.
  if (v4.includes("0.0.0.0/0") && v6.includes("::/0")) return [""];
  return [
    ...family(v4, "0.0.0.0/0", "ip saddr").map((m) =>
      m === "" ? "meta nfproto ipv4 " : m,
    ),
    ...family(v6, "::/0", "ip6 saddr").map((m) =>
      m === "" ? "meta nfproto ipv6 " : m,
    ),
  ];
}

/**
 * The forward rules of a cluster node (nothing on any other host). Ordered before the rules that keep a
 * container off the tailnet: the gateway's bridge may reach the cluster port of a tailnet address, and
 * a packet that docker translated to the published cluster port (`ct original`) is dropped
 * unless it came in on the tailnet.
 */
function clusterForwardRules(spec: HostSpec): string {
  const cluster = spec.gateway?.cluster;
  if (!cluster) return "";
  const port = cluster.port ?? GATEWAY_CLUSTER_DEFAULT_PORT;
  return `    # gateway.cluster: this host's gateway talks to the other nodes' cluster port over the tailnet, and only that.
    iifname "${GATEWAY_CLUSTER_BRIDGE}" oifname "tailscale0" ip daddr ${TAILNET_V4} tcp dport ${port} accept
    # The cluster port is published for the tailnet only: not for the public interface, not for a pod.
    meta l4proto tcp ct status dnat ct original proto-dst ${port} iifname != "tailscale0" drop
`;
}

/** The nftables ruleset for one host, ending in a newline. */
export function renderHostNft(spec: HostSpec): string {
  const publicLines: string[] = [];
  for (const r of inboundRules(spec, false)) {
    if (r.protocol === "icmp" || r.port === undefined) continue;
    publicLines.push(
      ...sourceMatches(r.sourceIps).map(
        (from) =>
          `    ${from}${r.protocol} dport ${r.port} accept # ${r.description}`,
      ),
    );
  }
  return `# orchestrator host ${spec.id}: the host's own firewall. Generated by \`orchestrator host converge\`; do not edit.
table inet ${HOST_FIREWALL_TABLE}
delete table inet ${HOST_FIREWALL_TABLE}
table inet ${HOST_FIREWALL_TABLE} {
  chain input {
    type filter hook input priority -10; policy drop;
    ct state invalid drop
    ct state established,related accept
    iifname "lo" accept
    # Containers: never the host's ssh, on any local address. (A drop is the
    # default below; the explicit reject answers at once instead of timing out.)
    iifname { "docker0", "br-*" } meta l4proto tcp fib daddr type local tcp dport 22 reject with tcp reset
    iifname { "docker0", "br-*" } drop
    meta l4proto { icmp, ipv6-icmp } accept
    udp sport 67 udp dport 68 accept # DHCP answer
    udp dport 546 accept # DHCPv6 answer
    iifname "tailscale0" tcp dport 22 accept # ssh over the tailnet: the way in
    udp dport ${TAILSCALE_UDP_PORT} accept # WireGuard: direct connections to the tailnet
${publicLines.join("\n")}
  }
  chain forward {
    type filter hook forward priority -10; policy accept;
${clusterForwardRules(spec)}    # A container reaching the tailnet through the HOST would act as the host
    # (its identity, its ACL tag).
    iifname { "docker0", "br-*" } oifname "tailscale0" drop
    iifname { "docker0", "br-*" } ip daddr ${TAILNET_V4} drop
    iifname { "docker0", "br-*" } ip6 daddr ${TAILNET_V6} drop
    # The cloud's metadata service answers on a link-local address with what
    # the SERVER is entitled to (on some clouds, credentials). The host's own
    # requests are \`output\`, never \`forward\`, so it keeps them.
    iifname { "docker0", "br-*" } ip daddr ${METADATA_V4} drop
    iifname { "docker0", "br-*" } ip6 daddr ${METADATA_V6} drop
  }
}
`;
}

/** The marker lines the section prints and `parseHostFirewall` reads. */
export type HostFirewallReport = "unchanged" | "armed" | "removed" | "none";

export function parseHostFirewall(output: string): HostFirewallReport {
  const m = /^host-firewall=(unchanged|armed|removed)$/m.exec(output);
  return (m?.[1] as HostFirewallReport | undefined) ?? "none";
}

/**
 * The section appended to the END of the converge. `apply` carries the rules;
 * `remove` takes the table, its unit and the sshd drop-in out (a spec that
 * turned the feature off). Idempotent: a host whose table already equals the
 * rules prints `unchanged` and arms nothing.
 */
export function renderHostFirewallSection(
  action: { apply: string } | { remove: true },
  marker: string,
): string {
  if ("remove" in action)
    return `
# ── Host firewall: off (machine.firewall.host: false) ───────────────────────
systemctl disable --now ${HOST_FIREWALL_UNIT} >/dev/null 2>&1 || true
nft delete table inet ${HOST_FIREWALL_TABLE} >/dev/null 2>&1 || true
rm -f ${HOST_FIREWALL_FILE} /etc/systemd/system/${HOST_FIREWALL_UNIT}
if [ -e ${HOST_SSHD_DROPIN} ]; then
  rm -f ${HOST_SSHD_DROPIN}
  systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 || true
fi
systemctl daemon-reload
echo "host-firewall=removed"
`;
  if (action.apply.includes(marker))
    throw new Error("the host firewall rules contain the heredoc delimiter");
  return `
# ── Host sshd: keys only, no forwarding ──────────────────────────────────────
# Checked with \`sshd -t\` before it is read, and BEFORE the firewall's rollback
# window opens: a drop-in that does not parse leaves the old file in place.
install -d -m 0755 /etc/ssh/sshd_config.d
cat > ${HOST_SSHD_DROPIN}.new <<'${marker}'
${HOST_SSHD_CONF.replace(/\n$/, "")}
${marker}
if ! cmp -s ${HOST_SSHD_DROPIN}.new ${HOST_SSHD_DROPIN} 2>/dev/null; then
  cp -a ${HOST_SSHD_DROPIN} ${HOST_SSHD_DROPIN}.prev 2>/dev/null || true
  mv -f ${HOST_SSHD_DROPIN}.new ${HOST_SSHD_DROPIN}
  if sshd -t; then
    systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 || true
    echo "host-sshd=applied"
  else
    if [ -e ${HOST_SSHD_DROPIN}.prev ]; then mv -f ${HOST_SSHD_DROPIN}.prev ${HOST_SSHD_DROPIN}; else rm -f ${HOST_SSHD_DROPIN}; fi
    echo "::error::the host sshd drop-in does not parse (sshd -t); the old one is back" >&2
    exit 1
  fi
else
  rm -f ${HOST_SSHD_DROPIN}.new
fi
rm -f ${HOST_SSHD_DROPIN}.prev

# ── Host firewall: the table of our own, under a rollback timer ──────────────
# Our table is separate from the distribution's firewall service, so stopping
# that service never flushes it. The rules are checked first (\`nft -c\`), the
# rollback armed second, the table loaded third; the engine cancels the timer
# only after a FRESH ssh connection works (host/host-firewall.ts).
if ! command -v nft >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nftables >/dev/null
fi
install -d -m 0755 ${HOST_FIREWALL_DIR}
cat > ${HOST_FIREWALL_FILE}.new <<'${marker}'
${action.apply.replace(/\n$/, "")}
${marker}
cat > /etc/systemd/system/${HOST_FIREWALL_UNIT} <<'${marker}'
[Unit]
Description=orchestrator host firewall
Before=network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f ${HOST_FIREWALL_FILE}
ExecStop=-/usr/sbin/nft delete table inet ${HOST_FIREWALL_TABLE}
[Install]
WantedBy=multi-user.target
${marker}
systemctl daemon-reload
if [ -f ${HOST_FIREWALL_FILE} ] && cmp -s ${HOST_FIREWALL_FILE}.new ${HOST_FIREWALL_FILE} \\
   && nft list table inet ${HOST_FIREWALL_TABLE} >/dev/null 2>&1; then
  rm -f ${HOST_FIREWALL_FILE}.new
  systemctl enable ${HOST_FIREWALL_UNIT} >/dev/null 2>&1 || true
  echo "host-firewall=unchanged"
else
  nft -c -f ${HOST_FIREWALL_FILE}.new
  systemctl stop ${HOST_FIREWALL_ROLLBACK_UNIT}.timer ${HOST_FIREWALL_ROLLBACK_UNIT}.service >/dev/null 2>&1 || true
  systemctl reset-failed ${HOST_FIREWALL_ROLLBACK_UNIT}.service >/dev/null 2>&1 || true
  systemd-run --quiet --unit=${HOST_FIREWALL_ROLLBACK_UNIT} --on-active=${HOST_FIREWALL_ROLLBACK_SECONDS} \\
    --description="orchestrator: take the host firewall out again unless a fresh connection confirmed it" \\
    /bin/sh -c 'nft delete table inet ${HOST_FIREWALL_TABLE} 2>/dev/null; rm -f ${HOST_FIREWALL_FILE}'
  mv -f ${HOST_FIREWALL_FILE}.new ${HOST_FIREWALL_FILE}
  nft -f ${HOST_FIREWALL_FILE}
  echo "host-firewall=armed"
fi
`;
}

/** Run over a FRESH connection: cancel the rollback, check the table is in force, keep it across reboots. */
export const HOST_FIREWALL_CONFIRM_SCRIPT = `set -eu
nft list table inet ${HOST_FIREWALL_TABLE} >/dev/null
systemctl stop ${HOST_FIREWALL_ROLLBACK_UNIT}.timer >/dev/null 2>&1 || true
systemctl reset-failed ${HOST_FIREWALL_ROLLBACK_UNIT}.service >/dev/null 2>&1 || true
systemctl enable ${HOST_FIREWALL_UNIT} >/dev/null 2>&1
echo "host-firewall=confirmed"
`;

export class HostFirewallError extends Error {}

/**
 * Drive the machine over what the converge reported: `armed` must be confirmed
 * over a fresh connection, and a confirmation that cannot be made leaves the
 * timer running (the host opens itself again) and fails the verb.
 */
export async function settleHostFirewall(
  report: HostFirewallReport,
  c: {
    hostId: string;
    ssh: Pick<SshRunner, "run">;
    target: SshTarget;
    log: (line: string) => void;
  },
): Promise<"confirmed" | "off" | "untouched"> {
  if (report === "none") return "untouched";
  const event =
    report === "unchanged"
      ? "observe_unchanged"
      : report === "removed"
        ? "observe_removed"
        : "observe_loaded";
  const observed = transition(hostFirewallLifecycle, "unobserved", event);
  if (!observed.ok)
    throw new HostFirewallError(
      `host ${c.hostId}: the host firewall machine refused ${event} (${observed.reason})`,
    );
  if (!observed.effects.includes("confirm-fresh-connection"))
    return observed.state === "off" ? "off" : "confirmed";

  c.log(
    `host firewall on ${c.hostId}: loaded; confirming over a fresh connection (it rolls back in ${HOST_FIREWALL_ROLLBACK_SECONDS / 60} minutes otherwise)`,
  );
  try {
    const out = await c.ssh.run(c.target, HOST_FIREWALL_CONFIRM_SCRIPT, {
      log: c.log,
    });
    if (!/^host-firewall=confirmed$/m.test(out))
      throw new Error("the host did not report the table confirmed");
  } catch (e) {
    const failed = transition(
      hostFirewallLifecycle,
      observed.state,
      "confirm_failed",
    );
    throw new HostFirewallError(
      `host ${c.hostId}: the host firewall was loaded but a fresh connection could not confirm it (${(e as Error).message}); the rollback timer is still running and takes the table out ${HOST_FIREWALL_ROLLBACK_SECONDS / 60} minutes after the load, so the host opens itself again — fix the path in, then re-run \`hq host converge\`${failed.ok ? "" : ` (${failed.reason})`}`,
    );
  }
  transition(hostFirewallLifecycle, observed.state, "confirm_ok");
  c.log(`host firewall on ${c.hostId}: confirmed, kept across reboots`);
  return "confirmed";
}

/**
 * The host's own table, tested from a container: one throwaway
 * container on a scratch bridge tries the host's addresses the way a pod's
 * developer would, and every one must refuse. It runs in the image Traefik
 * already runs (no pull), dropped of every capability, and is removed with its
 * network whatever happens. A tool missing in the image is a failure, not a
 * pass: an unrunnable probe proves nothing.
 */
const HOST_PROBE_NETWORK = "orchestrator-host-probe";

export const HOST_PROBE_SCRIPT = `set -u
IMG=$(docker inspect -f '{{.Image}}' traefik 2>/dev/null || true)
if [ -z "$IMG" ]; then echo "host-probe=skipped"; exit 0; fi
cleanup() { docker network rm ${HOST_PROBE_NETWORK} >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker network create ${HOST_PROBE_NETWORK} >/dev/null
GW=$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' ${HOST_PROBE_NETWORK} 2>/dev/null || true)
TSIP=$(tailscale ip -4 2>/dev/null | head -n1 || true)
PUBIP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -n1 || true)
probe() { docker run --rm --network ${HOST_PROBE_NETWORK} --cap-drop ALL --security-opt no-new-privileges:true --read-only --pids-limit 32 --entrypoint sh "$IMG" -c "$1"; }
if [ "$(probe 'command -v nc >/dev/null 2>&1 && echo present || echo missing' 2>/dev/null)" != present ]; then echo "host-probe=tool:missing"; exit 0; fi
try() { if [ -n "$2" ]; then if probe "echo | nc -w 3 $2 $3 >/dev/null 2>&1" >/dev/null 2>&1; then echo "host-probe=$1:reachable"; else echo "host-probe=$1:refused"; fi; fi; }
try bridge "$GW" 22
try tailnet "$TSIP" 22
try public "$PUBIP" 22
try metadata 169.254.169.254 80
echo "host-probe=done"
`;

type HostProbeReport = {
  done: boolean;
  skipped: boolean;
  toolMissing: boolean;
  reachable: string[];
  refused: string[];
};

function parseHostProbe(output: string): HostProbeReport {
  const rows = [
    ...output.matchAll(
      /^host-probe=([a-z-]+)(?::(reachable|refused|missing))?$/gm,
    ),
  ];
  const at = (v: string) => rows.filter((m) => m[2] === v).map((m) => m[1]!);
  return {
    done: rows.some((m) => m[1] === "done"),
    skipped: rows.some((m) => m[1] === "skipped"),
    toolMissing: rows.some((m) => m[1] === "tool" && m[2] === "missing"),
    reachable: at("reachable"),
    refused: at("refused"),
  };
}

/** Run the probe after the table is confirmed; a reachable address, or a probe that could not run, fails the converge. */
export async function probeHostFirewall(c: {
  hostId: string;
  ssh: Pick<SshRunner, "run">;
  target: SshTarget;
  log: (line: string) => void;
}): Promise<"proved" | "skipped"> {
  const r = parseHostProbe(
    await c.ssh.run(c.target, HOST_PROBE_SCRIPT, { log: c.log }),
  );
  if (r.skipped) {
    c.log(
      `host ${c.hostId}: the host's table was not tested from a container (no router container to borrow an image from)`,
    );
    return "skipped";
  }
  if (r.toolMissing)
    throw new HostFirewallError(
      `host ${c.hostId}: the probe container has no \`nc\`, so the host's table could not be tested from a container`,
    );
  if (r.reachable.length)
    throw new HostFirewallError(
      `host ${c.hostId}: a container on a fresh bridge opened a connection to the host's own address (${r.reachable.join(", ")}) — the host table is loaded but does not keep containers off the server`,
    );
  if (!r.done)
    throw new HostFirewallError(
      `host ${c.hostId}: the host table probe did not finish (no \`host-probe=done\`)`,
    );
  c.log(
    `host firewall on ${c.hostId}: proved from a container (refused: ${r.refused.join(", ") || "none to try"})`,
  );
  return "proved";
}
