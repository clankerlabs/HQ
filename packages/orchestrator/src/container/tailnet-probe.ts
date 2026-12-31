import { shellQuote } from "../host/converge.ts";
import { assessKeyExchange } from "./key-exchange.ts";
import type { VerifyDeps } from "./verify-result.ts";

export const TAILSCALE_PROBE_ATTEMPTS = 18;

export const TAILSCALE_PROBE_DELAY_S = 5;

/**
 * Prints `ts-hostname=`, `ts-online=`, `ts-ip=`, `sshd=` for the container.
 * `requireSshd: false` (the pod's `net`, which runs no sshd — every member's
 * sshd is on its own port, `memberPortProbeScript`) drops the `:22` check
 * from the wait and prints `sshd=skipped`; the default is byte-identical to
 * the single-container script.
 */
export function tailscaleProbeScript(
  container: string,
  opts: { requireSshd?: boolean } = {},
): string {
  const c = shellQuote(container);
  const requireSshd = opts.requireSshd ?? true;
  const sshdProbe = requireSshd
    ? `  if docker exec ${c} ss -tln 2>/dev/null | grep -q ':22 '; then SSHD=true; else SSHD=false; fi
`
    : "";
  const sshdCond = requireSshd ? ` && [ "$SSHD" = "true" ]` : "";
  const sshdLine = requireSshd
    ? `if [ "$SSHD" = "true" ]; then echo "sshd=listening"; else echo "sshd=missing"; fi`
    : `echo "sshd=skipped"`;
  return `set -u
ONLINE=false; HOST=""; IP=""; BACKEND=""; SSHD=false
for i in $(seq 1 ${TAILSCALE_PROBE_ATTEMPTS}); do
  J=$(docker exec ${c} tailscale status --json 2>/dev/null || echo '{}')
  # The name the tailnet gave the node is the first label of its DNS name: a stale device holding the
  # wanted name makes it "name-1", while the node's own HostName stays "name".
  HOST=$(printf '%s' "$J" | jq -r '(((.Self.DNSName // "") | split(".")[0]) | ascii_downcase) as $d | if $d == "" then (.Self.HostName // "") else $d end' 2>/dev/null || true)
  ONLINE=$(printf '%s' "$J" | jq -r '.Self.Online // false' 2>/dev/null || echo false)
  IP=$(printf '%s' "$J" | jq -r '.TailscaleIPs[0] // ""' 2>/dev/null || true)
  BACKEND=$(printf '%s' "$J" | jq -r '.BackendState // ""' 2>/dev/null || true)
${sshdProbe}  # In the container build, tailscaled can report Self.Online=false while
  # BackendState=Running and the node has its assigned tailnet IP. The runner
  # has already confirmed the exact device is online through the Tailscale API;
  # use the daemon's stable local state here rather than waiting out a false
  # negative from the CLI's Self.Online field.
  if { [ "$ONLINE" = "true" ] || [ "$BACKEND" = "Running" ]; } &&
    [ -n "$IP" ]${sshdCond}; then
    ONLINE=true
    break
  fi
  sleep ${TAILSCALE_PROBE_DELAY_S}
done
echo "ts-hostname=$HOST"
echo "ts-online=$ONLINE"
echo "ts-ip=$IP"
echo "ts-backend=$BACKEND"
# The client's version and each peer's session protocol, on ONE line (key-exchange.ts reads it).
printf 'ts-status=%s\\n' "$(printf '%s' "$J" | jq -c '{Version: (.Version // ""), BackendState: (.BackendState // ""), Peer: ((.Peer // {}) | map_values({HostName: (.HostName // ""), DNSName: (.DNSName // ""), Protocol: (.Protocol // "")}))}' 2>/dev/null || echo '{}')"
${sshdLine}
`;
}

export function parseTailscaleProbe(output: string): TailscaleProbe {
  const get = (k: string) =>
    new RegExp(`^${k}=(.*)$`, "m").exec(output)?.[1] ?? "";
  return {
    hostname: get("ts-hostname"),
    online: get("ts-online") === "true",
    ip: get("ts-ip"),
    sshd: get("sshd") === "listening",
    status: /^ts-status=(.*)$/m.exec(output)?.[1],
  };
}

/**
 * Says, for the connections a device holds, whether the key exchange is the hybrid post-quantum one
 * (key-exchange.ts). A connection that is classical, or a client that cannot show it, is a warning
 * with what to update; no connection yet is not one (the pod may simply not have been reached).
 */
export function reportKeyExchange(
  ts: TailscaleProbe,
  where: string,
  deps: Pick<VerifyDeps, "log">,
  warnings: string[],
): void {
  if (ts.status === undefined) return;
  const report = assessKeyExchange(ts.status, { where });
  if (report.state === "hybrid" || report.state === "no-connection") {
    deps.log(`verify: key exchange: ${report.message}`);
    return;
  }
  warnings.push(`key exchange: ${report.message}`);
}

export interface TailscaleProbe {
  hostname: string;
  online: boolean;
  ip: string;
  sshd: boolean;
  /** The client's status (`tailscale status --json`, reduced to the fields the key exchange is read from); absent when the probe did not print it. */
  status?: string | undefined;
}
