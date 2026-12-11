/**
 * The plain outputs a stage published, kept beside its state so another app in
 * the SAME state account can read them (`ctx.output`, docs/environments.md).
 *
 * One small JSON object per `<app>/<stage>` under the `orchestrator-outputs/`
 * prefix of the state bucket, written through the same Cloudflare object API
 * and the same token the state itself uses. The object holds names and
 * addresses only: it is written after `assertNoSecretOutputs` and a name check
 * (`cross-outputs.ts`), never carries the reserved `__env`, and is deleted
 * when the stage is removed. This module is the transport; the rules live in
 * `cross-outputs.ts` so they can be tested without any store.
 */

/** The state bucket every app of an account shares (the binary's fixed name). */
export const STATE_BUCKET = "sst-state";
/** The prefix the published outputs live under: distinct from the binary's own `app/`, `secret/`, … kinds. */
export const OUTPUTS_KIND = "orchestrator-outputs";

export interface StoredOutputs {
  version: 1;
  app: string;
  stage: string;
  /** The state account the object was written into; a reader in another account refuses it. */
  accountId: string;
  outputs: Record<string, unknown>;
}

export interface OutputsStore {
  /** The state account this store reads and writes. */
  readonly accountId: string;
  /** The stage's published outputs, or undefined when it has published none. */
  get(app: string, stage: string): Promise<StoredOutputs | undefined>;
  put(doc: StoredOutputs): Promise<void>;
  /** Remove the stage's object (idempotent). */
  delete(app: string, stage: string): Promise<void>;
}

/** An object of the shape `put` writes, for the key it was read from; anything else is refused. */
export function parseStoredOutputs(
  text: string,
  app: string,
  stage: string,
): StoredOutputs {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`the published outputs of ${app}/${stage} are not JSON`);
  }
  const d = raw as Partial<StoredOutputs> | null;
  if (
    !d ||
    typeof d !== "object" ||
    d.version !== 1 ||
    typeof d.accountId !== "string" ||
    !d.outputs ||
    typeof d.outputs !== "object" ||
    Array.isArray(d.outputs)
  )
    throw new Error(`the published outputs of ${app}/${stage} are malformed`);
  if (d.app !== app || d.stage !== stage)
    throw new Error(
      `the object stored for ${app}/${stage} says it belongs to ${String(d.app)}/${String(d.stage)}`,
    );
  return d as StoredOutputs;
}

/** An in-memory store: what tests and a dry run use. */
export function memoryOutputsStore(
  accountId: string,
  seed: readonly StoredOutputs[] = [],
): OutputsStore & { readonly docs: Map<string, StoredOutputs> } {
  const docs = new Map<string, StoredOutputs>();
  const k = (app: string, stage: string) => `${app}/${stage}`;
  for (const d of seed) docs.set(k(d.app, d.stage), d);
  return {
    accountId,
    docs,
    async get(app, stage) {
      return docs.get(k(app, stage));
    },
    async put(doc) {
      docs.set(k(doc.app, doc.stage), doc);
    },
    async delete(app, stage) {
      docs.delete(k(app, stage));
    },
  };
}

export interface CloudflareStoreOptions {
  accountId: string;
  /** The state token (`REPLICATOR_STATE_TOKEN`). Sent as the bearer and never put in a message. */
  token: string;
  fetch?: typeof fetch;
}

/** The store over the Cloudflare object API for the account's state bucket. */
export function cloudflareOutputsStore(
  o: CloudflareStoreOptions,
): OutputsStore {
  const f = o.fetch ?? fetch;
  const url = (app: string, stage: string) =>
    `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/r2/buckets/${STATE_BUCKET}/objects/${OUTPUTS_KIND}/${encodeURIComponent(app)}/${encodeURIComponent(stage)}`;
  const fail = async (what: string, res: Response): Promise<never> => {
    let why = "";
    try {
      const body = (await res.json()) as {
        errors?: { code?: number; message?: string }[];
      };
      why = (body.errors ?? [])
        .map((e) => `${e.message ?? ""}${e.code ? ` (${e.code})` : ""}`)
        .join("; ");
    } catch {
      /* not JSON */
    }
    throw new Error(
      `${what} failed: Cloudflare answered HTTP ${res.status}${why ? ` — ${why}` : ""}`,
    );
  };
  const auth = { authorization: `Bearer ${o.token}` };
  return {
    accountId: o.accountId,
    async get(app, stage) {
      const res = await f(url(app, stage), { headers: auth });
      if (res.status === 404) return undefined;
      if (!res.ok) return fail(`reading the outputs of ${app}/${stage}`, res);
      return parseStoredOutputs(await res.text(), app, stage);
    },
    async put(doc) {
      const res = await f(url(doc.app, doc.stage), {
        method: "PUT",
        headers: { ...auth, "content-type": "application/json" },
        body: `${JSON.stringify(doc)}\n`,
      });
      if (!res.ok)
        return fail(`publishing the outputs of ${doc.app}/${doc.stage}`, res);
    },
    async delete(app, stage) {
      const res = await f(url(app, stage), { method: "DELETE", headers: auth });
      if (!res.ok && res.status !== 404)
        return fail(`removing the outputs of ${app}/${stage}`, res);
    },
  };
}
