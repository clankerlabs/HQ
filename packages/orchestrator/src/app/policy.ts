/**
 * The organisation's policy as DATA, checked where a component is built.
 *
 * A diff step names a resource and what is happening to it, never its inputs, so
 * "which region is this machine in" and "does it carry the required labels" can
 * only be answered while the component is being constructed. The engine hands the
 * `policy:` block of the fleet file to the run in `ORCHESTRATOR_POLICY` (JSON); a
 * component that sets a location, a region or labels calls the checks below, and
 * a failure stops the run before anything is planned, naming the rule.
 *
 * An input that is not a plain string yet (a value another resource will
 * produce) cannot be judged and is let through: the rule is about what the
 * repository wrote, not what the provider later answers.
 */
export interface PolicyData {
  /** Locations and regions a component may be created in, as the component spells them (`hel1`, `WEUR`, `aws-eu-central-1`). Empty or absent: any. */
  allowedRegions?: readonly string[];
  /** Labels every machine must carry: the key, and the exact value (`""` requires only the key). */
  requiredLabels?: Readonly<Record<string, string>>;
}

export const POLICY_ENV = "ORCHESTRATOR_POLICY";

/** The rule names a violation carries; the engine's list is the same words. */
export type ComponentRule = "region" | "label";

export class PolicyError extends Error {
  readonly rule: ComponentRule;

  constructor(rule: ComponentRule, message: string) {
    super(`policy ${rule}: ${message}`);
    this.rule = rule;

    this.name = "PolicyError";
  }
}

/** The policy this run was handed; none when the variable is unset or empty. */
export function activePolicy(env: NodeJS.ProcessEnv = process.env): PolicyData {
  const raw = env[POLICY_ENV];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${POLICY_ENV} is not JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${POLICY_ENV} must be a JSON object`);
  return parsed as PolicyData;
}

/** Refuse a plain-string location or region outside `allowedRegions`. */
export function checkRegion(
  kind: string,
  name: string,
  region: unknown,
  policy: PolicyData = activePolicy(),
): void {
  const allowed = policy.allowedRegions ?? [];
  if (allowed.length === 0 || typeof region !== "string") return;
  if (!allowed.some((a) => a.toLowerCase() === region.toLowerCase()))
    throw new PolicyError(
      "region",
      `${kind} \`${name}\` is in \`${region}\`; allowed: ${allowed.join(", ")}`,
    );
}

/** Refuse labels that lack a required key or carry a different value. */
export function checkLabels(
  kind: string,
  name: string,
  labels: Readonly<Record<string, unknown>> | undefined,
  policy: PolicyData = activePolicy(),
): void {
  for (const [key, want] of Object.entries(policy.requiredLabels ?? {})) {
    const have = labels?.[key];
    if (have === undefined)
      throw new PolicyError(
        "label",
        `${kind} \`${name}\` has no \`${key}\` label (required${want === "" ? "" : `: ${key}=${want}`})`,
      );
    if (want !== "" && typeof have === "string" && have !== want)
      throw new PolicyError(
        "label",
        `${kind} \`${name}\` label \`${key}\` is \`${have}\`; required: \`${want}\``,
      );
  }
}
