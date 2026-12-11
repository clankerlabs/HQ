import * as cloudflare from "@pulumi/cloudflare";
import type { ProviderContext } from "../context.js";

/**
 * `resources.r2[]` — buckets the host PROVIDES on its stack, `{ protect: true }`
 * and with NO delete hook: a delete hook that emptied the bucket would make
 * a routine `pulumi destroy` wipe data, so
 * `orchestrator host down` refuses while a bucket exists and
 * `orchestrator resources destroy --host H --name N` is the ONLY path that
 * empties (resources/empty-r2.ts) and deletes one — by flipping protect off
 * (`options.unprotect`) and then leaving the bucket out (`options.exclude`).
 *
 * The bucket's cloud name is `name` verbatim — a host that replaces an older
 * bucket declares the name that bucket had, so
 * every `wrangler.toml` binding still resolves after the fresh `host up`
 * (the name is kept, the state is not).
 */
export function declareR2Buckets(ctx: ProviderContext): cloudflare.R2Bucket[] {
  const { spec, names, options } = ctx;
  const out: cloudflare.R2Bucket[] = [];
  const accountId = spec.ingress.accountId;
  for (const bucket of spec.resources.r2) {
    if (options.exclude?.includes(bucket.name)) continue;
    if (!accountId)
      throw new Error(
        `host ${spec.id}: resources.r2[${bucket.name}] needs \`ingress.accountId\` (the Cloudflare account the bucket lives in)`,
      );
    out.push(
      new cloudflare.R2Bucket(
        names.r2(bucket.name),
        { accountId, name: bucket.name, location: bucket.location },
        { protect: !options.unprotect?.includes(bucket.name) },
      ),
    );
  }
  return out;
}
