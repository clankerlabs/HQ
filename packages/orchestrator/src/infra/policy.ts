import type { DiffEvent } from "./driver.ts";
import { DURABLE_SCRIPT_SUFFIX } from "../index.ts";
import { urnLogicalName } from "../host/stack.ts";
import type { FleetPolicy } from "../schema/fleet.ts";

/**
 * The rules a repository's diff must satisfy before `env-deploy` applies it —
 * the checks CLAUDE.md states as prose, held as code over the diff's steps:
 *
 *   - data-bearing resources (buckets, databases, caches, Pages projects) are
 *     never deleted or replaced, unless the caller says so by name;
 *   - a Worker that owns Durable Objects (its script is named with the
 *     orchestrator's durable marker) is never deleted or replaced on ANY stage,
 *     unless the caller names it: its objects' storage goes with it;
 *   - no DNS record is deleted or replaced silently (a deploy that drops a
 *     front-door record is an outage) — the same rule as the host's DNS gate;
 *   - on a protected stage nothing at all is deleted.
 *
 * On top of those, the organisation's own rules are DATA: the `policy:` block of
 * the fleet file (`FleetPolicy`). Two of them are judged here, over the diff and
 * the app's declaration: `protectedKinds` (nothing of that kind is deleted or
 * replaced on any stage, and no `--allow-destroy` lifts it: the caller is not
 * the organisation) and `maxStages`. The other two, `allowedRegions` and
 * `requiredLabels`, need a resource's inputs, which a diff step does not carry;
 * they are handed to the run (`policyEnv`) and checked where the component is
 * built (`packages/orchestrator/src/app/policy.ts`), failing the run with the rule's name.
 */
export interface PolicyOptions {
  /** Resource names (logical) the caller has decided may be deleted or replaced. */
  allowDestroy?: readonly string[];
  /** The organisation's `policy:` block, when the fleet file has one. */
  data?: FleetPolicy;
}

type PolicyRule =
  | "data-loss"
  | "durable-object"
  | "dns"
  | "protected-stage"
  | "protected-kind"
  | "stage-count";

export interface PolicyViolation {
  rule: PolicyRule;
  op: string;
  type: string;
  name: string;
  /** The reason, for a rule whose line cannot say it in the common shape. */
  detail?: string;
}

/** The resource types behind each `protectedKinds` word: a component's (`cloudflare:index/r2Bucket:R2Bucket`) and a Terraform folder's (`aws_s3_bucket`). */
const KIND_TYPES: Readonly<
  Record<NonNullable<FleetPolicy["protectedKinds"]>[number], RegExp>
> = {
  bucket: /R2Bucket|_(bucket|storage_account|storage_container)$/,
  database:
    /RedisDatabase|neon:|Database|NeonProject|(^|_)(db|rds|sql|mssql|mysql|postgresql|database|dynamodb|redis|elasticache|docdb|neptune|spanner|bigtable|bigquery|redshift|cosmosdb|mongodbatlas|opensearch|elasticsearch|neon|planetscale)_/,
  dns: /DnsRecord|_dns_|_(record|record_set|zone)$/,
  site: /PagesProject|PagesDomain|_pages_(project|domain)$/,
  secrets:
    /SecretsStore|_secret(s|_version|manager_secret)?$|_kms_(crypto_)?key$|_key_vault/,
  server:
    /hcloud:index\/(server|firewall|sshKey):|(?<!_(db|sql|database|cluster|redis))_(instance|server|droplet|virtual_machine|firewall|ssh_key)$/i,
};
/** A disk or a file system a Terraform folder holds: data, and no word of `protectedKinds`. */
const DISK_TYPES = /_(volume|disk|file_system|filesystem|file_share)$/;

const DESTRUCTIVE = new Set(["delete", "replace", "delete-replaced"]);
const DATA_TYPES = [
  KIND_TYPES.bucket,
  KIND_TYPES.database,
  KIND_TYPES.site,
  KIND_TYPES.secrets,
  DISK_TYPES,
  /Project/,
];
const DURABLE_WORKER_TYPE = /WorkersScript/;

export function checkPolicy(
  events: readonly DiffEvent[],
  o: PolicyOptions,
  ctx: { protect: boolean },
): PolicyViolation[] {
  const allowed = new Set(o.allowDestroy ?? []);
  const kinds = o.data?.protectedKinds ?? [];
  const out: PolicyViolation[] = [];
  for (const e of events) {
    if (!DESTRUCTIVE.has(e.op)) continue;
    const name = urnLogicalName(e.urn);
    const v = (rule: PolicyViolation["rule"], detail?: string) =>
      out.push({
        rule,
        op: e.op,
        type: e.type,
        name,
        ...(detail ? { detail } : {}),
      });
    // The organisation's rule first, and never lifted by the caller's allow-list.
    const kind = kinds.find((k) => KIND_TYPES[k]?.test(e.type));
    if (kind) {
      v("protected-kind", `${kind} resources are protected by policy`);
      continue;
    }
    if (allowed.has(name) || e.expected) continue;
    if (
      DURABLE_WORKER_TYPE.test(e.type) &&
      name.endsWith(DURABLE_SCRIPT_SUFFIX)
    )
      v("durable-object");
    else if (ctx.protect) v("protected-stage");
    else if (KIND_TYPES.dns.test(e.type)) v("dns");
    else if (DATA_TYPES.some((t) => t.test(e.type))) v("data-loss");
  }
  return out;
}

/** The same check, as a list the CLI prints; empty means the diff may be applied. */
export function assertPolicy(
  events: readonly DiffEvent[],
  o: PolicyOptions,
  ctx: { protect: boolean },
): PolicyViolation[] {
  return checkPolicy(events, o, ctx);
}

/** `maxStages`: an app declaring more stages than the organisation allows. */
export function checkStageCount(
  app: string,
  stages: readonly string[],
  data: FleetPolicy | undefined,
): PolicyViolation[] {
  const max = data?.maxStages;
  if (max === undefined || stages.length <= max) return [];
  return [
    {
      rule: "stage-count",
      op: "declare",
      type: "app",
      name: app,
      detail: `${stages.length} stages declared (${stages.join(", ")}); policy allows ${max}`,
    },
  ];
}

/** The part of the policy a component reads while it is built, as the run's environment. */
export function policyEnv(data: FleetPolicy | undefined): NodeJS.ProcessEnv {
  if (!data) return {};
  const { allowedRegions, requiredLabels } = data;
  if (!allowedRegions?.length && !Object.keys(requiredLabels ?? {}).length)
    return {};
  return {
    ORCHESTRATOR_POLICY: JSON.stringify({
      ...(allowedRegions?.length ? { allowedRegions } : {}),
      ...(requiredLabels && Object.keys(requiredLabels).length
        ? { requiredLabels }
        : {}),
    }),
  };
}

/**
 * What a violation says beside its name when it carries no detail of its own: one entry per rule, so a
 * rule added to `PolicyRule` is a compile error here until it says what it needs to.
 */
const RULE_NOTE: Readonly<Record<PolicyRule, string>> = {
  "data-loss": "",
  "durable-object":
    " (a Worker with Durable Objects: their storage goes with it)",
  dns: "",
  "protected-stage": " (this stage is protected)",
  "protected-kind": "",
  "stage-count": "",
};

export function renderViolations(v: readonly PolicyViolation[]): string {
  return v
    .map(
      (x) =>
        `  ${x.rule}: ${x.op} ${x.type} \`${x.name}\`${
          x.detail ? ` (${x.detail})` : RULE_NOTE[x.rule]
        }`,
    )
    .join("\n");
}

/**
 * A repository's outputs are names and addresses. One that carries a value
 * the app stores as a secret (8+ characters, so a short word cannot trip it)
 * is refused: outputs end up in logs, summaries and the state's readable part.
 */
export function assertNoSecretOutputs(
  outputs: Record<string, unknown>,
  secretValues: readonly string[],
): void {
  const secrets = secretValues.filter((v) => v.length >= 8);
  const leaked: string[] = [];
  const visit = (key: string, v: unknown): void => {
    if (typeof v === "string") {
      if (secrets.some((s) => v.includes(s))) leaked.push(key);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) visit(`${key}.${k}`, x);
    }
  };
  for (const [k, v] of Object.entries(outputs)) visit(k, v);
  if (leaked.length)
    throw new Error(
      `output(s) ${leaked.join(", ")} hold a value stored as a secret: outputs are names and addresses, never credentials`,
    );
}
