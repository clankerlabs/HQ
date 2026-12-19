import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";

/**
 * THE INBOUND RULES OF A HOST, vendor-neutral: what a cloud's firewall (a
 * Hetzner firewall, an AWS security group) is told to allow. One list, so no
 * cloud can be opened wider than another by an omission in its provider.
 */
export interface FirewallRule {
  direction: "in";
  protocol: "tcp" | "udp" | "icmp";
  port?: string;
  sourceIps: string[];
  description: string;
}

const ANYWHERE = ["0.0.0.0/0", "::/0"];

/**
 * The inbound rules. NOTHING is open by default: the converge reaches the
 * host over the tailnet (host/tailnet.ts — the runner joins with an
 * ephemeral key for the length of one job), web traffic arrives through the
 * outbound tunnel, and developers reach their pods on the pods' own tailnet
 * devices. A public TCP port is exactly what a kernel bug in a stock
 * network stack needs (the MPTCP class), so a host exposes one
 * only when its owner wrote the line that opens it:
 *   - `firewall.ssh: true` — TCP/22 to the world. Required for `transport.provider: ssh`
 *     with `access.provider: none` (the schema refuses that pair without it); an escape hatch under
 *     `tailscale` that the docs advise against.
 *     `firewall.sshFrom` narrows it to the listed address ranges.
 *   - `firewall.mosh: true` — UDP/60000-61000 to the world. Mosh over the
 *     tailnet needs no rule, so this is only for a host reached publicly.
 *   - `firewall.web: true` — TCP/80 and TCP/443 to the world. Required for
 *     `ingress.provider: direct` (the schema refuses that without it): the
 *     host terminates TLS itself.
 *   - `sshBootstrap` (ProgramOptions): `host up`'s first apply on a host
 *     that is not on the tailnet yet opens 22 for the one converge that
 *     joins it; the second apply, without the flag, closes it again.
 * ICMP stays open: ping is how an operator tells "down" from "firewalled".
 */
export function firewallRules(ctx: ProviderContext): FirewallRule[] {
  return inboundRules(ctx.spec, ctx.options.sshBootstrap === true);
}

/**
 * The same list from the spec alone: what the HOST'S OWN firewall table
 * (host/host-firewall.ts) opens to the world, so it can never be wider or
 * narrower than the cloud's for the same host.
 */
export function inboundRules(
  spec: HostSpec,
  sshBootstrap: boolean,
): FirewallRule[] {
  const fw = spec.machine.firewall;
  const rules: FirewallRule[] = [];
  if (fw.ssh === true || sshBootstrap)
    rules.push({
      direction: "in",
      protocol: "tcp",
      port: "22",
      // The bootstrap apply opens 22 to anyone for the one converge that joins
      // the tailnet; a written range narrows the port the owner opened.
      sourceIps: fw.ssh === true && fw.sshFrom ? fw.sshFrom : ANYWHERE,
      description:
        fw.ssh === true
          ? "SSH management (machine.firewall.ssh: true)"
          : "SSH bootstrap: open for the first converge only; `orchestrator host up` closes it",
    });
  if (fw.mosh === true)
    rules.push({
      direction: "in",
      protocol: "udp",
      port: "60000-61000",
      sourceIps: ANYWHERE,
      description:
        "Mosh (Mobile Shell) on the public address (machine.firewall.mosh: true)",
    });
  if (fw.web === true)
    for (const port of ["80", "443"])
      rules.push({
        direction: "in",
        protocol: "tcp",
        port,
        sourceIps: ANYWHERE,
        description: `Web on the public address, TCP/${port} (machine.firewall.web: true)`,
      });
  rules.push({
    direction: "in",
    protocol: "icmp",
    sourceIps: ANYWHERE,
    description: "Ping",
  });
  return rules;
}
