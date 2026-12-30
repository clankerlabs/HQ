/**
 * Refuse a host `up`/`converge` whose plan would DELETE or REPLACE a DNS
 * record. Run before every HOST apply (host/engine.ts). Container records are not
 * program resources (dns/cloudflare.ts), so this gate never sees them — their
 * safety is the in-code ownership tag.
 *
 * What the gate holds:
 *   - The refusal has a NAMED override so an operator can proceed deliberately and the reason lands in the log:
 *       ALLOW_DNS_DELETION="<reason>"   permit delete/replace of DNS records
 *   - THE SIGNAL IS THE RETURN VALUE, never a piped `tee`'s exit status.
 *
 * The orchestrator state feeds the diff events straight in
 * (`stepsFromDiff`, infra/automation.ts) as `{op,type,urn}` triples.
 */
export type Step = [op: string, type: string, urn: string];

const DANGEROUS_OPS = new Set(["delete", "replace", "delete-replaced"]);
const isDns = (type: string) =>
  (type || "").includes("DnsRecord") || (type || "").includes("route53/record");

export interface GateInput {
  steps: Step[];
  allowDeletion?: string | undefined;
}

export interface GateResult {
  ok: boolean;
  reason: "ok" | "dns-deletion";
  lines: string[];
  steps: Step[];
}

export function assertNoDnsDeletions({
  steps,
  allowDeletion,
}: GateInput): GateResult {
  const lines = ["", "### Planned DNS changes", ""];
  const dns = steps.filter(([, type]) => isDns(type));
  if (dns.length === 0) lines.push("_none_");
  for (const [op, , urn] of dns)
    lines.push(`- \`${op}\` ${String(urn).split("::").pop()}`);

  const dangerous = steps.filter(
    ([op, type]) => DANGEROUS_OPS.has(op) && isDns(type),
  );
  if (dangerous.length > 0) {
    lines.push("");
    if (allowDeletion) {
      lines.push(
        `**DNS deletion PERMITTED by override.** Reason: ${allowDeletion}`,
      );
      for (const [op, , urn] of dangerous) lines.push(`- \`${op}\` ${urn}`);
    } else {
      lines.push(
        "**REFUSING: a DNS record is planned for deletion or replacement.**",
      );
      for (const [op, , urn] of dangerous) lines.push(`- \`${op}\` ${urn}`);
      lines.push("");
      lines.push(
        'If this is a deliberate cutover, re-run with ALLOW_DNS_DELETION="<reason>".',
      );
      return { ok: false, steps, lines, reason: "dns-deletion" };
    }
  }

  lines.push("");
  lines.push(
    `No DNS deletions planned. (${steps.length} planned steps inspected.)`,
  );
  return { ok: true, steps, lines, reason: "ok" };
}
