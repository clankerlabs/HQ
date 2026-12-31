import type { StateObjects } from "../providers/state/objects.ts";

/**
 * The plain outputs a stage published, kept beside its state so another app in
 * the SAME state account can read them (`ctx.output`, docs/environments.md).
 *
 * One small JSON object per `<app>/<stage>` under the `orchestrator-outputs/`
 * prefix of the state's home (providers/state/objects.ts). The object holds names and
 * addresses only: it is written after `assertNoSecretOutputs` and a name check
 * (`cross-outputs.ts`), never carries the reserved `__env`, and is deleted
 * when the stage is removed. This module is the transport; the rules live in
 * `cross-outputs.ts` so they can be tested without any store.
 */

/** The state bucket every app of an account shares . */
export const STATE_BUCKET = "hq-state";
/** The prefix the published outputs live under: beside the state and the stored values. */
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

/** The outputs among the objects of a state home. */
export function outputsStore(
  accountId: string,
  objects: StateObjects,
): OutputsStore {
  const key = (app: string, stage: string) => `${OUTPUTS_KIND}/${app}/${stage}`;
  return {
    accountId,
    async get(app, stage) {
      const text = await objects.get(key(app, stage));
      return text && parseStoredOutputs(text.toString("utf8"), app, stage);
    },
    put: (doc) =>
      objects.put(
        key(doc.app, doc.stage),
        Buffer.from(`${JSON.stringify(doc)}\n`),
      ),
    delete: (app, stage) => objects.delete(key(app, stage)),
  };
}
