import { escapeRegExp } from "@clankerlabs/common/core/values";
import { shellQuote } from "../host/converge.ts";
import { POD_STATE_DIR } from "./env.ts";
import { probePath } from "./traefik-probe.ts";
import {
  frontEndpointsLine,
  parseFrontEndpoints,
} from "./front-network-probe.ts";

/** The member-port window: the same 90s the tailnet+sshd wait has, since a member's sshd starts after `net` is healthy. */
export const MEMBER_PORT_PROBE_ATTEMPTS = 18;

export const MEMBER_PORT_PROBE_DELAY_S = 5;

/**
 * The member-HEALTH window: separate from and after the port window above —
 * sshd listening only proves the container booted, not that factory-start's
 * Procfile.dev stack actually came up inside it. Matches PUBLIC_PROBE's
 * total budget (150s) since the same "app may still be booting" reasoning
 * applies, just reached over the shared namespace instead of the tunnel.
 */
export const MEMBER_HEALTH_PROBE_ATTEMPTS = 30;

export const MEMBER_HEALTH_PROBE_DELAY_S = 5;

/** Written by images/entrypoint.sh's write_factory_start_status after factory-start's synchronous boot pass. */
export const FACTORY_START_STATUS_PATH = "/run/factory/factory-start.status";

/** The nat chain `images/bin/factory-pod-front` writes — the pod's `:22` front door. */
export const FRONT_DOOR_CHAIN = "FACTORY_FRONT";

/** The filter chain `images/bin/factory-pod-front` writes — ssh ports only from loopback and the tailnet. */
const SSH_GUARD_CHAIN = "FACTORY_SSH_IN";

/** The pod's outbound chain in `net` (`images/entrypoint.sh` `egress_lockdown_apply`). */
export const EGRESS_CHAIN = "FACTORY_EGRESS";

/**
 * ONE `ss -tln` inside `net`'s namespace (every member's sockets live
 * there), waited on until every member's sshd port listens or the window
 * ends, then one `member-port=<service>:<port>:listening|missing` line per
 * member.
 */
export function memberPortProbeScript(
  netContainer: string,
  ports: readonly { service: string; sshPort: number }[],
): string {
  const c = shellQuote(netContainer);
  const want = shellQuote(
    ports.map((p) => `${p.service}=${p.sshPort}`).join(" "),
  );
  return `set -u
WANT=${want}
L=""
for i in $(seq 1 ${MEMBER_PORT_PROBE_ATTEMPTS}); do
  L=$(docker exec ${c} ss -tln 2>/dev/null || true)
  ALL=true
  for spec in $WANT; do
    printf '%s\\n' "$L" | grep -q ":\${spec#*=} " || ALL=false
  done
  if [ "$ALL" = "true" ]; then break; fi
  sleep ${MEMBER_PORT_PROBE_DELAY_S}
done
for spec in $WANT; do
  if printf '%s\\n' "$L" | grep -q ":\${spec#*=} "; then
    echo "member-port=\${spec%%=*}:\${spec#*=}:listening"
  else
    echo "member-port=\${spec%%=*}:\${spec#*=}:missing"
  fi
done
`;
}

export interface MemberPortProbe {
  service: string;
  sshPort: number;
  listening: boolean;
}

export function parseMemberPortProbe(output: string): MemberPortProbe[] {
  const out: MemberPortProbe[] = [];
  for (const m of output.matchAll(
    /^member-port=([^:\n]+):(\d+):(listening|missing)$/gm,
  ))
    out.push({
      service: m[1]!,
      sshPort: Number(m[2]),
      listening: m[3] === "listening",
    });
  return out;
}

/**
 * The pod's ssh HOST KEY, so a person can pin it before the first connect. The
 * pod's `net` mints one ed25519 pair into the pod-state volume and every member's
 * sshd presents it, so it is the same before and after a switch or a rebuild.
 * Read from the public half only.
 */
export function podHostKeyScript(netContainer: string): string {
  return `set -u\ndocker exec ${shellQuote(netContainer)} cat ${POD_STATE_DIR}/hostkeys/ssh_host_ed25519_key.pub 2>/dev/null || true\n`;
}

/** The first `ssh-ed25519 <key>` of a public key file (a comment, if any, is dropped). */
export function parsePodHostKey(output: string): string | undefined {
  const m = /^(ssh-ed25519 [A-Za-z0-9+/]+={0,2})(?:\s.*)?$/m.exec(output);
  return m?.[1];
}

/**
 * The pod's security posture, proved from outside the containers.
 *
 * `net` must answer `docker exec` first (`posture=ready`; anything else is a
 * failure, never a skip). Then, AS EACH MEMBER'S DEVELOPER USER
 * (never root: root is exempt and is the pod's own daemons):
 *
 * - tailnet: a NEW TCP connection to the tailnet's own resolver
 *   (`100.100.100.100:53`, present on every tailnet client) must be refused
 *   at once (`pod.tailnet: deny`). A refusal is the kernel's "admin
 *   prohibited"; a connection that opens is `reachable`.
 * - sudo: `sudo -n true` must fail (`pod.sudo: none`).
 *
 * `unprobed` is a member with no bash to try with: a warning, not a pass.
 */
export const TAILNET_PROBE_ADDRESS = "100.100.100.100";

export const TAILNET_PROBE_PORT = 53;

/** Where a cloud serves instance metadata (IPv4); the host table refuses it from every container. */
const METADATA_PROBE_ADDRESS = "169.254.169.254";

/** A literal public address (IPv4) an isolated member must not open a connection to: only the proxy is its way out. */
const ISOLATED_LITERAL_PROBE_ADDRESS = "1.1.1.1";

export function postureProbeScript(
  netContainer: string,
  members: readonly {
    service: string;
    container: string;
    user: string;
    /** A member of its own network namespace (`pod.isolated`): a literal public address must be unreachable, the proxy being its only exit. */
    isolated?: boolean | undefined;
  }[],
  want: {
    tailnet: boolean;
    sudo: boolean;
    /**
     * The host's own addresses, tried FROM each member: the
     * pod's bridge gateways, the cloud's metadata address and the host's
     * public address must refuse a new connection; the host's tailnet
     * address too unless `pod.tailnet` is `allow`. `proxyHost` is one name
     * the pod's proxy lets through, which must still open, so "everything
     * is refused" cannot pass as a proof.
     */
    reach?: { tailnetHost: boolean; proxyHost?: string | undefined };
  },
): string {
  const lines = [
    "set -u",
    // A net that does not answer `docker exec` is a failure, never a skip.
    `if docker exec ${shellQuote(netContainer)} true 2>/dev/null; then echo "posture=ready"; else echo "posture=unreadable"; exit 0; fi`,
  ];
  const reach = want.reach;
  if (reach) {
    lines.push(
      `GWS=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}' ${shellQuote(netContainer)} 2>/dev/null || true)`,
      `TSIP=$(tailscale ip -4 2>/dev/null | head -n1 || true)`,
      `PUBIP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -n1 || true)`,
      `reach() { docker exec -u "$1" "$2" timeout 3 bash -c "exec 3<>/dev/tcp/$3/$4" >/dev/null 2>&1; }`,
      `say() { if reach "$1" "$2" "$4" "$5"; then echo "reach-probe=$3:reachable"; else echo "reach-probe=$3:refused"; fi; }`,
    );
  }
  for (const m of members) {
    const c = shellQuote(m.container);
    const u = shellQuote(m.user);
    const svc = shellQuote(m.service);
    lines.push(
      `if docker exec -u ${u} ${c} bash -c true >/dev/null 2>&1; then`,
    );
    if (want.tailnet)
      lines.push(
        `  if docker exec -u ${u} ${c} timeout 3 bash -c 'exec 3<>/dev/tcp/${TAILNET_PROBE_ADDRESS}/${TAILNET_PROBE_PORT}' >/dev/null 2>&1; then echo "tailnet-probe="${svc}":reachable"; else echo "tailnet-probe="${svc}":refused"; fi`,
      );
    if (want.sudo)
      lines.push(
        `  if docker exec -u ${u} ${c} sudo -n true >/dev/null 2>&1; then echo "sudo-probe="${svc}":allowed"; else echo "sudo-probe="${svc}":denied"; fi`,
      );
    if (reach) {
      const call = (name: string, addr: string, port: number) =>
        `say ${u} ${c} ${shellQuote(`${m.service}:${name}`)} ${addr} ${port}`;
      lines.push(
        `  for a in $GWS; do ${call("bridge", '"$a"', 22)}; done`,
        `  ${call("metadata", METADATA_PROBE_ADDRESS, 80)}`,
        `  [ -z "$PUBIP" ] || ${call("public", '"$PUBIP"', 22)}`,
      );
      // Around the proxy: its namespace has no route but the pod's own /24,
      // so a literal public address must refuse (a name goes through the proxy).
      if (m.isolated)
        lines.push(`  ${call("literal", ISOLATED_LITERAL_PROBE_ADDRESS, 443)}`);
      if (reach.tailnetHost)
        lines.push(
          `  [ -z "$TSIP" ] || ${call("tailnet-host", '"$TSIP"', 22)}`,
        );
      if (reach.proxyHost) {
        if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(reach.proxyHost))
          throw new Error(
            `not a host name: ${JSON.stringify(reach.proxyHost)}`,
          );
        lines.push(
          `  if reach ${u} ${c} ${reach.proxyHost} 443; then echo "proxy-probe="${svc}":open"; else echo "proxy-probe="${svc}":closed"; fi`,
        );
      }
    }
    lines.push("else");
    if (want.tailnet) lines.push(`  echo "tailnet-probe="${svc}":unprobed"`);
    if (want.sudo) lines.push(`  echo "sudo-probe="${svc}":unprobed"`);
    if (reach) lines.push(`  echo "reach-probe="${svc}":unprobed"`);
    lines.push("fi");
  }
  return `${lines.join("\n")}\n`;
}

export interface PostureProbe {
  /** The probe could not look (the container did not answer `docker exec`, or it said nothing): a failure. */
  unreadable: boolean;
  tailnet: { service: string; result: "reachable" | "refused" | "unprobed" }[];
  sudo: { service: string; result: "allowed" | "denied" | "unprobed" }[];
  /** `<service>:<what>` of each address a member could still open, and members with no bash to try with. */
  reach: {
    service: string;
    target: string;
    result: "reachable" | "refused" | "unprobed";
  }[];
  /** One name the proxy allows: `open` is the proof that the refusals are real. */
  proxy: { service: string; result: "open" | "closed" }[];
}

export function parsePostureProbe(output: string): PostureProbe {
  return {
    unreadable: !/^posture=ready$/m.test(output),
    tailnet: [
      ...output.matchAll(
        /^tailnet-probe=([^:\n]+):(reachable|refused|unprobed)$/gm,
      ),
    ].map((m) => ({
      service: m[1]!,
      result: m[2] as PostureProbe["tailnet"][number]["result"],
    })),
    sudo: [
      ...output.matchAll(/^sudo-probe=([^:\n]+):(allowed|denied|unprobed)$/gm),
    ].map((m) => ({
      service: m[1]!,
      result: m[2] as PostureProbe["sudo"][number]["result"],
    })),
    reach: [
      ...output.matchAll(
        /^reach-probe=([^:\n]+)(?::([^:\n]+))?:(reachable|refused|unprobed)$/gm,
      ),
    ].map((m) => ({
      service: m[1]!,
      target: m[2] ?? "",
      result: m[3] as PostureProbe["reach"][number]["result"],
    })),
    proxy: [...output.matchAll(/^proxy-probe=([^:\n]+):(open|closed)$/gm)].map(
      (m) => ({
        service: m[1]!,
        result: m[2] as PostureProbe["proxy"][number]["result"],
      }),
    ),
  };
}

/**
 * ONE probe per member of its own default port's health path, via `docker
 * exec` inside `net` (every member's port is reachable there, same as
 * `memberPortProbeScript`) — a member whose sshd listens but whose app
 * never started (factory-start failed, or its Procfile command crashed)
 * fails HERE, not silently. A PENDING set that shrinks as each member
 * answers 200, mirroring `bootstrapProbeScript`'s idiom exactly: a member
 * that succeeds early stops being re-curled by later attempts, and only
 * genuinely stuck members burn the rest of the window. One
 * `member-health=<service>:<port>:<code>` line per member, `code` "000"
 * when it never answered within the window.
 */
export interface MemberHealthTarget {
  service: string;
  port: number;
  health: string;
}

export function memberHealthProbeScript(
  netContainer: string,
  targets: readonly MemberHealthTarget[],
): string {
  const c = shellQuote(netContainer);
  for (const t of targets)
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(t.service))
      throw new Error(`not a service name: ${JSON.stringify(t.service)}`);
  const lines = targets
    .map((t) => {
      const path = probePath(t.health);
      return `${t.service}\t${t.port}\t${path}`;
    })
    .join("\n");
  return `set -u
TAB="$(printf '\\t')"
PENDING=${shellQuote(lines)}
for i in $(seq 1 ${MEMBER_HEALTH_PROBE_ATTEMPTS}); do
  STILL=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    svc="\${line%%"$TAB"*}"; rest="\${line#*"$TAB"}"; port="\${rest%%"$TAB"*}"; hpath="\${rest#*"$TAB"}"
    CODE=$(docker exec ${c} curl -s -m 5 -o /dev/null -w '%{http_code}' "http://localhost:$port$hpath" 2>/dev/null || echo 000)
    if [ "$CODE" = "200" ]; then
      echo "member-health=$svc:$port:200"
    else
      STILL="$STILL$line
"
    fi
  done <<< "$PENDING"
  PENDING="$STILL"
  [ -z "$PENDING" ] && break
  sleep ${MEMBER_HEALTH_PROBE_DELAY_S}
done
while IFS= read -r line; do
  [ -n "$line" ] || continue
  svc="\${line%%"$TAB"*}"; rest="\${line#*"$TAB"}"; port="\${rest%%"$TAB"*}"
  echo "member-health=$svc:$port:000"
done <<< "$PENDING"
`;
}

export interface MemberHealthProbe {
  service: string;
  port: number;
  code: string;
  healthy: boolean;
}

export function parseMemberHealthProbe(output: string): MemberHealthProbe[] {
  const out: MemberHealthProbe[] = [];
  for (const m of output.matchAll(/^member-health=([^:\n]+):(\d+):(\d{3})$/gm))
    out.push({
      service: m[1]!,
      port: Number(m[2]),
      code: m[3]!,
      healthy: m[3] === "200",
    });
  return out;
}

/**
 * The tail of a stuck member's `FACTORY_START_STATUS_PATH` — a fallback
 * DETAIL source for the health-probe failure message: "the app never
 * answered" is true either way, but "factory-start itself errored" (this
 * file's first line) vs. "factory-start reported ok, so the process it
 * started crashed on its own after boot" changes where you'd look next.
 * Best-effort: absent (a very old image, or nothing ever wrote it) prints
 * nothing rather than failing the probe on a missing file.
 */
export function factoryStartStatusScript(container: string): string {
  return `docker exec ${shellQuote(container)} cat ${shellQuote(FACTORY_START_STATUS_PATH)} 2>/dev/null || true
`;
}

/** Prints the nat rules of the front-door chain as `iptables -S` renders them (nothing when the chain is absent). */
export function frontDoorProbeScript(netContainer: string): string {
  return `set -u
docker exec ${shellQuote(netContainer)} iptables -t nat -S ${FRONT_DOOR_CHAIN} 2>/dev/null || true
`;
}

/**
 * The port the front door sends `:22` to: the `--to-ports` of the chain's
 * REDIRECT rule (phase 1), or the port of a DNAT `--to-destination` (the
 * phase-2 forward `factory-pod-front` writes for an isolated member);
 * undefined when the chain is absent or empty.
 */
export function parseFrontDoorProbe(output: string): number | undefined {
  for (const line of output.split("\n")) {
    if (!line.startsWith(`-A ${FRONT_DOOR_CHAIN} `)) continue;
    const redirect = /--to-ports (\d+)\b/.exec(line);
    if (redirect) return Number(redirect[1]);
    const dnat = /--to-destination \S*:(\d+)\b/.exec(line);
    if (dnat) return Number(dnat[1]);
  }
  return undefined;
}

/**
 * The pod's isolation as the host sees it, one line per fact: for each ssh
 * port the pod must guard, whether `net` holds the EXACT reset rule
 * (`iptables -C`); that loopback and the tailnet interface are let through
 * (a guard without them would lock the owner out); whether INPUT jumps to the
 * chain; and who is on the pod's front network. With `egress`, also whether
 * the outbound chain is in force in BOTH families: the OUTPUT jump and its last
 * rule (a reject of everything when the proxy is the boundary, a reject of the
 * tailnet interface when it is not).
 */
export function isolationProbeScript(
  netContainer: string,
  frontNetworkName: string,
  ports: readonly number[],
  tailnetIface = "tailscale0",
  egress?: { proxy: boolean },
): string {
  const net = shellQuote(netContainer);
  const chk = (rule: string) =>
    `docker exec ${net} iptables -C ${SSH_GUARD_CHAIN} ${rule} 2>/dev/null`;
  return `set -u
for p in ${ports.join(" ")}; do
  if ${chk('-p tcp --syn --dport "$p" -j REJECT --reject-with tcp-reset')}; then echo "guard-port=$p:reset"; else echo "guard-port=$p:open"; fi
done
for i in lo ${shellQuote(tailnetIface)}; do
  if docker exec ${net} iptables -C ${SSH_GUARD_CHAIN} -i "$i" -j RETURN 2>/dev/null; then echo "guard-return=$i:yes"; else echo "guard-return=$i:no"; fi
done
if docker exec ${net} iptables -C INPUT -j ${SSH_GUARD_CHAIN} 2>/dev/null; then echo hooked=yes; else echo hooked=no; fi
${egress ? egressChainLines(net, egress.proxy, tailnetIface) : ""}${frontEndpointsLine(frontNetworkName)}
`;
}

/** The two facts per family a pod's outbound chain must hold, one `egress-*=<tool>:yes|no` line each. */
function egressChainLines(
  net: string,
  proxy: boolean,
  tailnetIface: string,
): string {
  const last = proxy ? "-j REJECT" : `-o ${shellQuote(tailnetIface)} -j REJECT`;
  return ["iptables", "ip6tables"]
    .map(
      (t) =>
        `if docker exec ${net} ${t} -C OUTPUT -j ${EGRESS_CHAIN} 2>/dev/null; then echo "egress-hook=${t}:yes"; else echo "egress-hook=${t}:no"; fi
if docker exec ${net} ${t} -C ${EGRESS_CHAIN} ${last} 2>/dev/null; then echo "egress-final=${t}:yes"; else echo "egress-final=${t}:no"; fi
`,
    )
    .join("");
}

export interface IsolationProbe {
  /** Per wanted port: does the guard reset new connections to it. */
  ports: Record<number, boolean>;
  /** Per interface: is it let through the guard. */
  returns: Record<string, boolean>;
  hooked: boolean;
  /** Per family: the outbound chain's OUTPUT jump (`hook`) and its last rule (`final`). */
  egress: Record<string, { hook: boolean; final: boolean }>;
  /** Containers on the pod's front network, sorted. */
  endpoints: string[];
}

export function parseIsolationProbe(output: string): IsolationProbe {
  const probe: IsolationProbe = {
    ports: {},
    returns: {},
    hooked: false,
    egress: {},
    endpoints: parseFrontEndpoints(output),
  };
  for (const line of output.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = /^guard-port=(\d+):(reset|open)$/.exec(line)))
      probe.ports[Number(m[1])] = m[2] === "reset";
    else if ((m = /^guard-return=(\S+):(yes|no)$/.exec(line)))
      probe.returns[m[1]!] = m[2] === "yes";
    else if ((m = /^egress-(hook|final)=(\S+):(yes|no)$/.exec(line))) {
      const fam = (probe.egress[m[2]!] ??= { hook: false, final: false });
      fam[m[1] as "hook" | "final"] = m[3] === "yes";
    } else if (line.trim() === "hooked=yes") probe.hooked = true;
  }
  return probe;
}

/**
 * Whether the LOADED dynamic file (`dynamic/<project>.yml`, the one Traefik
 * watches) points at `expectedUrl` — the selected member's default-port
 * URL `http://dev-{user}-net-1:<port>`. Ports are pairwise disjoint across
 * members (validate), so the URL names exactly one member. Prints
 * `apex-target=present|missing` and the file's URLs for the log.
 */
export function apexTargetScript(
  routesPath: string,
  expectedUrl: string,
): string {
  const p = shellQuote(routesPath);
  return `set -u
if [ -f ${p} ] && grep -qE ${shellQuote(`url: ${escapeRegExp(expectedUrl)}$`)} ${p}; then
  echo "apex-target=present"
else
  echo "apex-target=missing"
fi
echo "apex-urls=$( { grep -oE 'url: [^ ]+' ${p} 2>/dev/null || true; } | sed 's/^url: //' | tr '\\n' ' ')"
`;
}

export function parseApexTarget(output: string): boolean {
  return /^apex-target=present$/m.test(output);
}

/** The URLs the loaded file carries (for the failure message). */
export function parseApexUrls(output: string): string[] {
  const m = /^apex-urls=(.*)$/m.exec(output);
  return (m?.[1] ?? "").split(" ").filter((x) => x.length > 0);
}

/**
 * `net`'s CURRENT id and LIVE network namespace (the `ns/net` link of its
 * pid), and for every container in the list — the members AND a
 * `services.redis` member's two sidecars and a `services.s3` member's
 * store, which join `net` the same way (never the one-shot `s3-init`: it
 * has exited, so it has no live namespace to check) —
 * its `HostConfig.NetworkMode` and its own live namespace. A container
 * joined `net`'s namespace at creation: when `net` was recreated since,
 * the mode still names the OLD id; when `net` was restarted IN PLACE (same
 * id, new namespace) only the namespace link tells.
 */
export function namespaceCheckScript(
  netContainer: string,
  memberContainers: readonly string[],
): string {
  const members = memberContainers.map((m) => shellQuote(m)).join(" ");
  return `set -u
ns_of() { pid=$(docker inspect -f '{{.State.Pid}}' "$1" 2>/dev/null || echo 0); [ "$pid" -gt 0 ] 2>/dev/null && readlink "/proc/$pid/ns/net" 2>/dev/null || true; }
NET_ID=$(docker inspect -f '{{.Id}}' ${shellQuote(netContainer)} 2>/dev/null || true)
echo "net-id=$NET_ID"
echo "net-ns=$(ns_of ${shellQuote(netContainer)})"
for c in ${members}; do
  MODE=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c" 2>/dev/null || true)
  echo "netns=$c:$MODE ns=$(ns_of "$c")"
done
`;
}

export interface NamespaceCheck {
  /** Empty when `net` is not a container the daemon knows. */
  netId: string;
  /** `net`'s live namespace link (`net:[…]`); empty when unknown (a fake, a stopped net). */
  netNs: string;
  members: { container: string; mode: string; ns: string }[];
  /**
   * Containers whose mode is not `container:<netId>`, or whose live
   * namespace differs from `net`'s (both known) — including ones docker
   * does not know (mode "").
   */
  stray: string[];
}

export function parseNamespaceCheck(output: string): NamespaceCheck {
  const netId = /^net-id=(.*)$/m.exec(output)?.[1] ?? "";
  const netNs = /^net-ns=(.*)$/m.exec(output)?.[1]?.trim() ?? "";
  const members: NamespaceCheck["members"] = [];
  for (const m of output.matchAll(
    /^netns=([^:\n]+):([^\n]*?)(?: ns=(\S*))?$/gm,
  ))
    members.push({ container: m[1]!, mode: m[2]!, ns: m[3] ?? "" });
  const want = netId ? `container:${netId}` : "";
  return {
    netId,
    netNs,
    members,
    stray: members
      .filter(
        (m) => !want || m.mode !== want || (netNs && m.ns && m.ns !== netNs),
      )
      .map((m) => m.container),
  };
}

/**
 * Recreate the named member services against `net`'s CURRENT namespace.
 * `--no-deps` is load-bearing: without it compose applies `--force-recreate`
 * to `net` too (a dependency), which would kill the very namespace the
 * members are being re-joined to — and every other member with it.
 */
export function healMembersScript(
  composeCmd: string,
  services: readonly string[],
): string {
  return `set -u
${composeCmd} up -d --force-recreate --no-deps ${services.map((s) => shellQuote(s)).join(" ")}
`;
}
