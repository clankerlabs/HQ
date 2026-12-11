import * as upstash from "@upstash/pulumi";
import type { ProviderContext } from "../context.js";
import { isExistingUpstash } from "../../schema/host.js";

/**
 * `resources.upstash[]` — global Redis databases on the host stack,
 * `{ protect: true }`. The
 * inputs are fixed (`region: global`, `tls: true`, `eviction: false`). `databaseName` is immutable after create, so a spec
 * that wants a specific cloud name (the one a replaced database had)
 * states it explicitly
 * rather than relying on the `{namePrefix}-{name}` default.
 *
 * The provider credential (`UPSTASH_EMAIL` / `UPSTASH_API_KEY`) reaches the
 * DEFAULT provider through the workspace environment (host/engine.ts), so no
 * explicit `upstash.Provider` resource is declared — it would be a second
 * place the credential lives.
 *
 * An `existing` entry (schema/host.ts `UpstashExisting`) declares NOTHING:
 * the database is another owner's, the container engine reads its REST
 * pair straight from the two references, and there is no management
 * credential to put in the environment. A host that
 * reuses a database two other environments already share is that case.
 */
export function declareUpstashDatabases(
  ctx: ProviderContext,
): upstash.RedisDatabase[] {
  const { spec, names, cloud, options } = ctx;
  const out: upstash.RedisDatabase[] = [];
  for (const db of spec.resources.upstash) {
    if (isExistingUpstash(db)) continue;
    if (options.exclude?.includes(db.name)) continue;
    out.push(
      new upstash.RedisDatabase(
        names.upstash(db.name),
        {
          databaseName: cloud.upstashDatabase(db.name, db.databaseName),
          region: "global",
          primaryRegion: db.primaryRegion,
          tls: true,
          eviction: false,
        },
        { protect: !options.unprotect?.includes(db.name) },
      ),
    );
  }
  return out;
}
