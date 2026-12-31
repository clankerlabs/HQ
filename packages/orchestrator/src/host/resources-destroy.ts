import { assertStateOutlivesRun } from "../infra/index.ts";
import { emptyR2Bucket } from "../providers/resources/empty-r2.ts";
import { type HostSpec, isExistingUpstash } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import { assertWithinBudget } from "./cost.ts";
import type { HostEngineDeps } from "./deps.ts";
import { phase } from "./phase.ts";
import { resourceDestroyLifecycle } from "./resource-destroy-lifecycle.ts";
import { gatedPreview, openHostStack } from "./stack.ts";

/**
 * `orchestrator resources destroy --host H --name N` — the ONLY path that
 * deletes a shared backend. Three applies, each reviewable:
 * (1) protect off, (2) empty the bucket on the runner, (3) the resource
 * left out of the program so `up` deletes it.
 */
export async function resourcesDestroy(
  spec: HostSpec,
  name: string,
  deps: HostEngineDeps,
): Promise<void> {
  // Both applies build the program from the spec as it is now (its place, size and disk), so a
  // machine over its budget is refused before anything is read (host/cost.ts).
  assertWithinBudget(spec, "resources destroy");
  const bucket = spec.resources.r2.find((b) => b.name === name);
  const db = spec.resources.upstash.find((d) => d.name === name);
  if (!bucket && !db)
    throw new Error(
      `host ${spec.id} provides no resource named \`${name}\` (resources.r2[].name / resources.upstash[].name)`,
    );
  assertStateOutlivesRun(spec, deps.env);
  if (db && isExistingUpstash(db))
    throw new Error(
      `resources destroy refuses: \`${name}\` is an EXISTING database (resources.upstash[].existing on host ${spec.id}) — not ours to destroy. The host stack holds no resource for it; remove the entry from hosts/${spec.id}.yml and the containers simply stop receiving its exports.`,
    );

  // The order is the lifecycle's (`resource-destroy-lifecycle.ts`): nothing is emptied before the delete has been read and gated.
  const kind = bucket ? "bucket" : "database";
  const run = phase(resourceDestroyLifecycle);
  run.fire("unprotect");
  deps.log(`resources destroy ${name}: step 1/3 — unprotect`);
  const step1 = await openHostStack(spec, deps, { unprotect: [name] });
  await gatedPreview(step1.stack, deps);
  await step1.stack.up();

  // The delete is read (and gated) BEFORE anything is emptied: a diff the gate refuses must not
  // find a bucket that is already empty and a resource that is still declared.
  run.fire("gate");
  const step3 = await openHostStack(spec, deps, { exclude: [name] });
  await gatedPreview(step3.stack, deps);

  if (bucket) {
    run.fire("empty", { kind });
    deps.log(`resources destroy ${name}: step 2/3 — empty the bucket`);
    const creds = await step1.provider.resolve([
      secretName(bucket.credentialsFrom.accessKeyId),
      secretName(bucket.credentialsFrom.secretAccessKey),
    ]);
    await emptyR2Bucket({
      accountId: spec.ingress.accountId!,
      bucket: bucket.name,
      accessKeyId: creds[secretName(bucket.credentialsFrom.accessKeyId)]!,
      secretAccessKey:
        creds[secretName(bucket.credentialsFrom.secretAccessKey)]!,
      fetch: deps.fetch,
      log: deps.log,
    });
  } else {
    run.fire("nothing_to_empty", { kind });
    deps.log(
      `resources destroy ${name}: step 2/3 — nothing to empty for an upstash database`,
    );
  }

  deps.log(`resources destroy ${name}: step 3/3 — delete`);
  run.fire("delete");
  await step3.stack.up();
  deps.log(
    `resources destroy ${name}: done. Remove it from hosts/${spec.id}.yml, or the next \`host up\` re-creates it.`,
  );
}
