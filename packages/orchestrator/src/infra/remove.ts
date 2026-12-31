import { phase } from "../host/phase.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import { emptyR2Bucket } from "../providers/resources/empty-r2.ts";
import { r2CredentialFromToken } from "../providers/resources/r2-credentials.ts";
import { infraRemoveLifecycle } from "./infra-lifecycle.ts";
import type { ExportedState } from "./driver.ts";
import { checkPolicy, renderViolations } from "./policy.ts";
import type { RepoInfra } from "./repo.ts";
import type { FleetPolicy } from "../schema/fleet.ts";
import { isInfrastructure, urnLogicalName } from "../host/stack.ts";
import { emptyPagesProject } from "../providers/resources/empty-pages.ts";
import { programEnv } from "./repo.ts";
import { STATE_TOKEN_ENV } from "./state.ts";

/** The removal was not started: it is not confirmed, or a policy keeps a resource. */
export class RemovalRefusedError extends Error {}

/** The provider's type token of an R2 bucket in a stage's state. */
const R2_BUCKET = "cloudflare:index/r2Bucket:R2Bucket";
/** The same for a Pages project. */
const PAGES_PROJECT = "cloudflare:index/pagesProject:PagesProject";
/**
 * Receiving mail on a domain of a zone. The provider deletes it with a call that names the ZONE only,
 * which turns Email Routing off for every domain in it, another stage's included. So a removal never
 * deletes it: the records stay, and the run says where a person takes them out.
 */
const EMAIL_ROUTING_DNS = "cloudflare:index/emailRoutingDns:EmailRoutingDns";

type Resource = ExportedState["resources"][number];

/** What exists at a provider: not the stack, a component or a provider's own entry. */
function realResources(state: ExportedState): Resource[] {
  return state.resources.filter(
    (r) => r.custom !== false && !isInfrastructure(r.type),
  );
}

const line = (r: Resource): string => `${r.type} ${urnLogicalName(r.urn)}`;

/** What a removal reads beside the stage: the state token's environment, the HTTP client and where to say what it did. */
export interface RemoveDeps {
  env?: NodeJS.ProcessEnv | undefined;
  fetch?: FetchLike | undefined;
  log?: ((line: string) => void) | undefined;
}

/**
 * The R2 buckets the stage holds, read from its state: a bucket that still holds objects cannot
 * be deleted, so each is emptied first (every object, every unfinished multipart upload). The S3
 * credential is derived from the state token, the one Cloudflare token the stage already uses; a
 * token that cannot give one is said so and the removal goes on, as it did before a bucket was
 * emptied here (it fails at that bucket if it holds objects). A failure to empty a bucket that the
 * credential did reach stops the removal before anything is deleted.
 */
async function emptyStageBuckets(
  infra: RepoInfra,
  resources: readonly Resource[],
  deps: RemoveDeps,
): Promise<void> {
  const log = deps.log ?? (() => {});
  const buckets = resources
    .filter((r) => r.type === R2_BUCKET)
    .map((r) => ({
      bucket: String(r.outputs?.name ?? r.id ?? ""),
      accountId: String(r.outputs?.accountId ?? infra.account),
    }))
    .filter((b) => b.bucket !== "");
  if (buckets.length === 0) return;
  const token = deps.env?.[STATE_TOKEN_ENV];
  const f = deps.fetch ?? (fetch as unknown as FetchLike);
  let credential;
  try {
    if (!token) throw new Error(`${STATE_TOKEN_ENV} is not set`);
    credential = await r2CredentialFromToken({
      apiToken: token,
      accountId: infra.account,
      fetch: f,
    });
  } catch (e) {
    log(
      `warning: the stage's bucket(s) ${buckets.map((b) => b.bucket).join(", ")} are not emptied first: ${(e as Error).message}`,
    );
    return;
  }
  for (const b of buckets) {
    log(`emptying the bucket ${b.bucket} before it is deleted`);
    await emptyR2Bucket({
      accountId: b.accountId,
      bucket: b.bucket,
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      fetch: f,
      log,
    });
  }
}

/** Clear the old deployments of the stage's sites: Cloudflare refuses to delete a project that has many. */
async function emptyStageSites(
  infra: RepoInfra,
  resources: readonly Resource[],
  deps: RemoveDeps,
): Promise<void> {
  const token = deps.env?.[STATE_TOKEN_ENV];
  for (const r of resources.filter((x) => x.type === PAGES_PROJECT)) {
    const project = String(r.outputs?.name ?? r.id ?? "");
    if (!project || !token) continue;
    await emptyPagesProject({
      accountId: String(r.outputs?.accountId ?? infra.account),
      project,
      token,
      fetch: deps.fetch ?? (fetch as unknown as FetchLike),
      log: deps.log ?? (() => {}),
    });
  }
}

async function deleteSecrets(
  infra: RepoInfra,
  log: (line: string) => void,
): Promise<void> {
  const names = await infra.driver.listStageSecretNames();
  await infra.driver.removeSecrets(names);
  log(
    `deleted ${names.length} stored secret(s) of ${infra.definition.name}/${infra.stage}`,
  );
}

export interface RemoveOptions {
  /** What the caller typed: `remove <stage>`, needed by every stage but a preview. */
  confirm?: string | undefined;
  /** Delete the stage's own stored secrets too. The app-wide ones stay: other stages read them. */
  withSecrets?: boolean;
  /** The organisation's `policy:` block: a kind it protects stops the removal. */
  policy?: FleetPolicy | undefined;
}

/**
 * `orchestrator infra remove`, as one function: the CLI verb and the preview expiry's `--remove`
 * both go through it, so a stage is taken down by exactly one code path. Removed means GONE: the
 * marks that would make the provider keep a resource are lifted first, and the removal fails when
 * the state still holds a resource afterwards. Any stage but a preview is refused, with the list of
 * what would be deleted, until the caller types `remove <stage>`. The program runs with the lenient
 * outputs reader because the stage's producers may be gone.
 *
 * Safe to run again: a removal that failed half way continues from what the state still holds.
 */
export async function removeStage(
  infra: RepoInfra,
  o: RemoveOptions = {},
  deps: RemoveDeps = {},
): Promise<string> {
  const { stage, driver } = infra;
  const app = `${infra.definition.name}/${stage}`;
  const log = deps.log ?? (() => {});
  // The order is the lifecycle's (`infra-lifecycle.ts`).
  const run = phase(infraRemoveLifecycle);
  let held = realResources(await driver.exportState());
  const violations = checkPolicy(
    held.map((r) => ({ op: "delete", urn: r.urn, type: r.type })),
    o.policy ? { data: o.policy } : {},
    { protect: false },
  ).filter((v) => v.rule === "protected-kind");
  const facts = {
    confirmed: infra.preview || o.confirm?.trim() === `remove ${stage}`,
    kept: violations.length,
  };
  if (violations.length) {
    run.fire("refuse", facts);
    throw new RemovalRefusedError(
      `policy: ${violations.length} violation(s), nothing removed\n${renderViolations(violations)}`,
    );
  }
  if (held.length === 0) {
    // Nothing to delete, so nothing to confirm: only the empty state's own object goes.
    await driver.remove(
      await programEnv(infra, undefined, { outputs: "lenient" }),
    );
    await infra.forgetOutputs();
    if (o.withSecrets && facts.confirmed) await deleteSecrets(infra, log);
    return `${app}: nothing to remove, its state records no resource`;
  }
  if (!facts.confirmed) {
    run.fire("refuse", facts);
    throw new RemovalRefusedError(
      [
        `nothing removed: ${app} holds ${held.length} resource(s), and a removal deletes them all with their data, with no backup`,
        ...held.map((r) => `  ${line(r)}`),
        `to delete them, add --confirm "remove ${stage}"`,
      ].join("\n"),
    );
  }
  run.fire("authorize", facts);
  // What someone deleted by hand leaves the state here: the provider answers 404 to its delete, which
  // would stop the removal half way.
  run.fire("refresh", facts);
  const env = await programEnv(infra, undefined, { outputs: "lenient" });
  const recorded = held.length;
  await driver.refresh(env);
  held = realResources(await driver.exportState());
  if (held.length < recorded)
    log(`${recorded - held.length} resource(s) were already gone`);
  run.fire("release", facts);
  const mail = held.filter((r) => r.type === EMAIL_ROUTING_DNS);
  if (mail.length || held.some((r) => r.protect || r.retainOnDelete))
    await driver.releaseResources([EMAIL_ROUTING_DNS]);
  run.fire("empty", facts);
  await emptyStageBuckets(infra, held, deps);
  await emptyStageSites(infra, held, deps);
  run.fire("remove", facts);
  await driver.remove(env);
  const left = realResources(await driver.exportState());
  if (left.length)
    throw new Error(
      `${app} is not gone: ${left.length} resource(s) are left; run the removal again\n${left.map((r) => `  ${line(r)}`).join("\n")}`,
    );
  run.fire("verify", facts);
  run.fire("forget", facts);
  await infra.forgetOutputs();
  for (const r of mail)
    log(
      `kept the mail records of ${String(r.outputs?.name ?? urnLogicalName(r.urn))}: deleting them here would turn Email Routing off for the whole zone. Remove that domain in Cloudflare, under the zone's Email Routing settings`,
    );
  if (o.withSecrets) await deleteSecrets(infra, log);
  else if (!infra.preview)
    log(
      `the stored secrets of ${app} are kept; --with-secrets deletes them too`,
    );
  if (!infra.preview)
    log(
      `the config still declares ${stage}: take it out of \`stages\`, or the next deploy creates it again`,
    );
  return `${app} removed: ${held.length - mail.length} resource(s) deleted, none left`;
}
