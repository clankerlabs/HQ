import type { ResolvedManifest } from "../schema/resolved.js";
import { isExistingUpstash, type HostSpec } from "../schema/host.js";
import { secretName } from "../schema/refs.js";
import { cloudNames } from "../host/layout.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import type { EnvEntry } from "./env.js";

/**
 * `resources.*.exports` → env entries. A manifest names a host-provided
 * backend and the env NAMES its values should appear under; the VALUES come
 * from two places, neither of them a stack output (the outputs are the four
 * non-secret names, `no-secret-outputs.test.ts`):
 *
 *   - R2: the bucket is `name` itself; the endpoint is derived from the
 *     host's Cloudflare account; the S3 token pair is a host secret
 *     (`resources.r2[].credentialsFrom`, minted once in the dashboard).
 *   - Upstash, create form: the REST url + token are read from the Upstash
 *     management API with the host's management credential, by the database
 *     name the host program created (`cloudNames().upstashDatabase`). Neither
 *     value is read from a secret output of another environment's stack: a
 *     stack output is not a vault.
 *   - Upstash, `existing` form: the REST url + token ARE the two references
 *     (`existing.restUrlFrom` / `existing.restTokenFrom`), resolved through
 *     the host's secrets provider like every other `secret:NAME` (the url
 *     may also be spelled plain). No management API call, no management
 *     credential: this is how a host hands its containers a database it
 *     does not own.
 *
 * A manifest resource the host does not provide is refused by name: the
 * bucket would otherwise be reachable only if it happened to exist.
 */
const UPSTASH_API = "https://api.upstash.com/v2/redis/databases";

function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

interface UpstashDatabase {
  database_id: string;
  database_name: string;
  endpoint: string;
  rest_token: string;
}

export async function resolveResourceExports(c: {
  manifest: ResolvedManifest;
  host: HostSpec;
  secrets: Record<string, string>;
  fetch: FetchLike;
}): Promise<EnvEntry[]> {
  const { manifest, host } = c;
  const out: EnvEntry[] = [];
  const push = (name: string | undefined, value: string) => {
    if (name) out.push({ name, value, source: "resources" });
  };

  for (const r of manifest.resources.r2) {
    const provided = host.resources.r2.find((b) => b.name === r.name);
    if (!provided)
      throw new Error(
        `resources.r2[${r.name}]: host ${host.id} provides no r2 bucket named \`${r.name}\` (hosts/${host.id}.yml resources.r2)`,
      );
    if (!host.ingress.accountId)
      throw new Error(
        `resources.r2[${r.name}]: host ${host.id} has no ingress.accountId to derive the R2 endpoint from`,
      );
    const ak = c.secrets[secretName(provided.credentialsFrom.accessKeyId)];
    const sk = c.secrets[secretName(provided.credentialsFrom.secretAccessKey)];
    if ((r.exports.accessKeyId && !ak) || (r.exports.secretAccessKey && !sk))
      throw new Error(
        `resources.r2[${r.name}]: the host secrets ${secretName(provided.credentialsFrom.accessKeyId)} / ${secretName(provided.credentialsFrom.secretAccessKey)} are not resolved`,
      );
    push(r.exports.endpoint, r2Endpoint(host.ingress.accountId));
    push(r.exports.accessKeyId, ak ?? "");
    push(r.exports.secretAccessKey, sk ?? "");
    push(r.exports.bucket, r.name);
  }

  let listed: UpstashDatabase[] | undefined;
  for (const r of manifest.resources.upstash) {
    const provided = host.resources.upstash.find((d) => d.name === r.name);
    if (!provided)
      throw new Error(
        `resources.upstash[${r.name}]: host ${host.id} provides no upstash database named \`${r.name}\``,
      );
    if (!r.exports.restUrl && !r.exports.restToken) continue;
    if (isExistingUpstash(provided)) {
      const { restUrlFrom, restTokenFrom } = provided.existing;
      const url = restUrlFrom.startsWith("secret:")
        ? c.secrets[secretName(restUrlFrom)]
        : restUrlFrom;
      const token = c.secrets[secretName(restTokenFrom)];
      if ((r.exports.restUrl && !url) || (r.exports.restToken && !token))
        throw new Error(
          `resources.upstash[${r.name}]: the existing database's references ${restUrlFrom} / ${restTokenFrom} are not resolved in host ${host.id}'s secrets provider`,
        );
      push(r.exports.restUrl, url ?? "");
      push(r.exports.restToken, token ?? "");
      continue;
    }
    if (!listed) {
      const email = c.secrets[secretName(provided.credentialsFrom.email)];
      const apiKey = c.secrets[secretName(provided.credentialsFrom.apiKey)];
      if (!email || !apiKey)
        throw new Error(
          `resources.upstash[${r.name}]: the host's Upstash management credential (${secretName(provided.credentialsFrom.email)} / ${secretName(provided.credentialsFrom.apiKey)}) is not resolved`,
        );
      const res = await c.fetch(UPSTASH_API, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${email}:${apiKey}`).toString("base64")}`,
          Accept: "application/json",
        },
      });
      const text = await res.text();
      if (!res.ok)
        throw new Error(
          `Upstash database list failed: HTTP ${res.status} — check the management credential`,
        );
      listed = JSON.parse(text) as UpstashDatabase[];
    }
    const dbName = cloudNames(host).upstashDatabase(
      r.name,
      provided.databaseName,
    );
    const db = listed.find((d) => d.database_name === dbName);
    if (!db)
      throw new Error(
        `resources.upstash[${r.name}]: no Upstash database named \`${dbName}\` exists — has \`orchestrator host up\` created it?`,
      );
    push(r.exports.restUrl, `https://${db.endpoint}`);
    push(r.exports.restToken, db.rest_token);
  }
  return out;
}
