import { OUTPUTS_KIND, STATE_BUCKET } from "./outputs-store.js";

/**
 * Listing what an app holds in the state bucket, with when each object was last
 * written (docs/environments.md, "Preview expiry"). Read-only, over the same
 * Cloudflare object API and the same token the state itself uses; the
 * bucket's layout is the binary's own (`app/<app>/<stage>`), plus the
 * `orchestrator-outputs/<app>/<stage>` object every deploy rewrites
 * (outputs-store.ts). A stage's last write is the newer of the two.
 */

/** The binary's own kind for a stage's state; the outputs kind is `OUTPUTS_KIND`. */
const STATE_KIND = "app";

export interface StateObject {
  key: string;
  /** When the object was last written. */
  lastModified: Date;
}

export interface StateLister {
  /** The state account this lister reads. */
  readonly accountId: string;
  /** Every object whose key starts with `prefix`. */
  list(prefix: string): Promise<StateObject[]>;
}

/** An in-memory lister: what tests and a dry run use. */
export function memoryStateLister(
  accountId: string,
  objects: readonly StateObject[],
): StateLister {
  return {
    accountId,
    async list(prefix) {
      return objects.filter((o) => o.key.startsWith(prefix));
    },
  };
}

export interface CloudflareListerOptions {
  accountId: string;
  /** The state token (`REPLICATOR_STATE_TOKEN`). Sent as the bearer and never put in a message. */
  token: string;
  fetch?: typeof fetch;
}

interface ListBody {
  result?: { key?: string; last_modified?: string }[];
  result_info?: { cursor?: string; is_truncated?: boolean };
  errors?: { code?: number; message?: string }[];
}

/** A page is at most this many objects; a listing stops after `MAX_PAGES` (a bucket with more than 50,000 objects for one app is not a state bucket). */
const PAGE = 1000;
const MAX_PAGES = 50;

/** The lister over the Cloudflare object API for the account's state bucket. */
export function cloudflareStateLister(o: CloudflareListerOptions): StateLister {
  const f = o.fetch ?? fetch;
  return {
    accountId: o.accountId,
    async list(prefix) {
      const out: StateObject[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = new URLSearchParams({
          prefix,
          per_page: String(PAGE),
          ...(cursor ? { cursor } : {}),
        });
        const res = await f(
          `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/r2/buckets/${STATE_BUCKET}/objects?${q.toString()}`,
          { headers: { authorization: `Bearer ${o.token}` } },
        );
        let body: ListBody = {};
        try {
          body = (await res.json()) as ListBody;
        } catch {
          /* not JSON */
        }
        if (!res.ok) {
          const why = (body.errors ?? [])
            .map((e) => `${e.message ?? ""}${e.code ? ` (${e.code})` : ""}`)
            .join("; ");
          throw new Error(
            `listing the state bucket under ${prefix} failed: Cloudflare answered HTTP ${res.status}${why ? ` — ${why}` : ""}`,
          );
        }
        for (const item of body.result ?? []) {
          if (!item.key) continue;
          const at = Date.parse(item.last_modified ?? "");
          if (Number.isNaN(at))
            throw new Error(
              `the state bucket lists ${item.key} without a readable last-modified time; nothing is removed on a guess`,
            );
          out.push({ key: item.key, lastModified: new Date(at) });
        }
        cursor = body.result_info?.cursor;
        if (!body.result_info?.is_truncated || !cursor) return out;
      }
      throw new Error(
        `the state bucket lists more than ${MAX_PAGES * PAGE} objects under ${prefix}`,
      );
    },
  };
}

/** The stage a key names under `<kind>/<app>/`, or undefined (not a stage object). */
export function stageOfKey(
  kind: string,
  app: string,
  key: string,
): string | undefined {
  const prefix = `${kind}/${app}/`;
  if (!key.startsWith(prefix)) return undefined;
  const first = key.slice(prefix.length).split("/")[0] ?? "";
  const stage = first.replace(/\.json$/, "");
  return /^[a-z][a-z0-9-]*$/.test(stage) ? stage : undefined;
}

export interface StageStamp {
  stage: string;
  lastModified: Date;
}

/** The app's stages in the bucket and when each was last written (the newer of its state and its published outputs), sorted by name. */
export async function listStages(
  lister: StateLister,
  app: string,
): Promise<StageStamp[]> {
  const found = new Map<string, Date>();
  for (const kind of [STATE_KIND, OUTPUTS_KIND])
    for (const o of await lister.list(`${kind}/${app}/`)) {
      const stage = stageOfKey(kind, app, o.key);
      if (!stage) continue;
      const had = found.get(stage);
      if (!had || had < o.lastModified) found.set(stage, o.lastModified);
    }
  return [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([stage, lastModified]) => ({ stage, lastModified }));
}
