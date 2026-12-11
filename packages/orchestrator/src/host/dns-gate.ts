/**
 * Refuse a host `up`/`converge` whose plan would DELETE or REPLACE a DNS
 * record. Run before every HOST apply (host/engine.ts). Container records are not
 * program resources (dns/cloudflare.ts), so this gate never sees them — their
 * safety is the in-code ownership tag.
 *
 * What the gate holds:
 *   - IT FAILS CLOSED. An unparseable or empty preview means the gate
 *     learned nothing, and "learned nothing" is not "safe to apply". Both
 *     refusal classes have a NAMED override so an operator can proceed
 *     deliberately and the reason lands in the log:
 *       ALLOW_DNS_DELETION="<reason>"   permit delete/replace of DNS records
 *       ALLOW_EMPTY_PREVIEW="<reason>"  permit a plan with no parsed steps
 *   - BOTH JSON SHAPES, UNIONED. A `--json` preview is either one object
 *     with a `steps` array or a stream of newline-delimited events; a
 *     single-line event stream is also valid JSON, so an if/else on
 *     `JSON.parse` reports "no deletions" while holding a delete.
 *   - THE SIGNAL IS THE RETURN VALUE, never a piped `tee`'s exit status.
 *
 * The orchestrator state feeds the diff events straight in
 * (`stepsFromDiff`, infra/automation.ts), so the gate reads the same
 * `{op,type,urn}` triples whether a preview came from the binary's JSON or
 * a parsed document.
 */
export type Step = [op: string, type: string, urn: string];

const DANGEROUS_OPS = new Set(["delete", "replace", "delete-replaced"]);
const isDns = (type: string) =>
  (type || "").includes("DnsRecord") || (type || "").includes("route53/record");

interface StepMeta {
  op?: string;
  type?: string;
  urn?: string;
}

function dedupeSort(steps: Step[]): Step[] {
  const seen = new Set<string>();
  const out: Step[] = [];
  for (const s of steps) {
    const k = s.join(" ");
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  return out.sort((a, b) => a.join().localeCompare(b.join()));
}

/** Collect `[op, type, urn]` from a raw preview `--json` document (either shape). */
export function collectSteps(raw: string): Step[] {
  const steps: Step[] = [];
  const add = (meta: StepMeta | undefined) => {
    if (meta && meta.op) steps.push([meta.op, meta.type ?? "", meta.urn ?? ""]);
  };
  let doc: unknown = null;
  try {
    doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  if (doc && typeof doc === "object" && !Array.isArray(doc)) {
    const d = doc as {
      steps?: StepMeta[];
      resourcePreEvent?: { metadata?: StepMeta };
    };
    for (const entry of d.steps ?? []) add(entry);
    add(d.resourcePreEvent?.metadata);
  }
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let event: unknown;
    try {
      event = JSON.parse(t);
    } catch {
      continue;
    }
    if (event && typeof event === "object")
      add(
        (event as { resourcePreEvent?: { metadata?: StepMeta } })
          .resourcePreEvent?.metadata,
      );
  }
  return dedupeSort(steps);
}

export interface GateInput {
  steps: Step[];
  allowDeletion?: string | undefined;
  allowEmpty?: string | undefined;
}

export interface GateResult {
  ok: boolean;
  reason: "ok" | "dns-deletion" | "empty-preview";
  lines: string[];
  steps: Step[];
}

export function assertNoDnsDeletions({
  steps,
  allowDeletion,
  allowEmpty,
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

  if (steps.length === 0) {
    lines.push("");
    if (allowEmpty) {
      lines.push(
        `**Empty preview PERMITTED by override.** Reason: ${allowEmpty}`,
      );
    } else {
      lines.push(
        "**REFUSING: the preview produced no machine-readable steps.**",
      );
      lines.push(
        "The format may have changed, or the preview failed. Read the raw preview",
      );
      lines.push(
        'before applying, or re-run with ALLOW_EMPTY_PREVIEW="<reason>".',
      );
      return { ok: false, steps, lines, reason: "empty-preview" };
    }
  }

  lines.push("");
  lines.push(
    `No DNS deletions planned. (${steps.length} planned steps inspected.)`,
  );
  return { ok: true, steps, lines, reason: "ok" };
}
