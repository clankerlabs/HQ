import { phase } from "../host/phase.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { emptyR2Bucket } from "../providers/resources/empty-r2.js";
import { r2CredentialFromToken } from "../providers/resources/r2-credentials.js";
import { infraRemoveMachine } from "./infra.machine.js";
import type { RepoInfra } from "./repo.js";
import { programEnv } from "./repo.js";
import { STATE_TOKEN_ENV } from "./state.js";

export class ProtectedStageError extends Error {}

/** The provider's type token of an R2 bucket in a stage's state. */
const R2_BUCKET = "cloudflare:index/r2Bucket:R2Bucket";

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
  deps: RemoveDeps,
): Promise<void> {
  const log = deps.log ?? (() => {});
  const { resources } = await infra.driver.exportState();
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
    credential = await r2CredentialFromToken({ apiToken: token, fetch: f });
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

/**
 * `orchestrator infra remove`, as one function: the CLI verb and the preview
 * expiry's `--remove` both go through it, so a stage is taken down by exactly
 * one code path. A protected stage is refused unless the caller names `*`
 * (a preview is never protected, `stageProtects`); the program runs
 * with the lenient outputs reader because the stage's producers may be gone;
 * the stage's published outputs are forgotten after the resources are.
 *
 * A stage that is deleted (not a protected one, whose resources are retained) has its buckets
 * emptied first, so a stage that holds objects is removed with nobody at the keyboard.
 */
export async function removeStage(
  infra: RepoInfra,
  allowDestroy: readonly string[],
  deps: RemoveDeps = {},
): Promise<string> {
  const stage = infra.stage;
  // The order is the machine's (`infra.machine.ts`): buckets emptied, resources removed, outputs forgotten.
  const run = phase(infraRemoveMachine);
  const facts = {
    protect: infra.protect,
    allowAll: allowDestroy.includes("*"),
  };
  if (infra.protect && !facts.allowAll) {
    run.fire("refuse", facts);
    throw new ProtectedStageError(
      `${stage} is a protected stage; removal needs --allow-destroy '*'`,
    );
  }
  run.fire("authorize", facts);
  if (!infra.protect) {
    run.fire("empty", facts);
    await emptyStageBuckets(infra, deps);
  }
  run.fire("remove", facts);
  await infra.driver.remove(
    await programEnv(infra, undefined, { outputs: "lenient" }),
  );
  run.fire("forget", facts);
  await infra.forgetOutputs();
  return `${infra.definition.name}/${stage} removed`;
}
