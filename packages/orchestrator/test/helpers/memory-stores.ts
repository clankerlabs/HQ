import type {
  OutputsStore,
  StoredOutputs,
} from "../../src/infra/outputs-store.js";
import type { StateLister, StateObject } from "../../src/infra/state-list.js";

/** An in-memory outputs store: the published outputs a test seeds. */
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

/** An in-memory state lister: the objects a test seeds. */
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
