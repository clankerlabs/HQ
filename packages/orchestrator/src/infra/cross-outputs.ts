import { assertNoSecretOutputs } from "./policy.js";
import type { OutputsStore, StoredOutputs } from "./outputs-store.js";

/**
 * Cross-app outputs (docs/environments.md, "Reading another app's outputs").
 *
 * A stage may read plain outputs another app published, with
 * `ctx.output(app, stage, key)`. The rules this module holds, none of which
 * needs a network (the store is injected):
 *
 *   - READ-ONLY and PLAIN: only what a producer returned from `run()` and
 *     published after `assertNoSecretOutputs`; never a value the producer
 *     stored as a secret, never an output named like one (`publishable`);
 *   - SAME STATE ACCOUNT ONLY (rule `same-state-account`): an edge naming
 *     another account, or an object written into another account, is refused;
 *   - DECLARED UP FRONT: the edges are `dependsOn` entries the engine resolves
 *     BEFORE the stage runs, so a missing output fails the run at the start
 *     naming both apps and the key, and `orchestrator doctor` can list the graph;
 *   - SCALAR: an output read through `ctx.output` is a string, number or
 *     boolean (a plain address or id), handed over as a string.
 */

export const SAME_STATE_ACCOUNT = "same-state-account";

export interface EdgeRef {
  app: string;
  stage: string;
  key: string;
  accountId?: string;
}

export interface Consumer {
  app: string;
  stage: string;
  /** The state account of the consumer: where it reads, and the only one it may read from. */
  accountId: string;
}

const describeEdge = (c: Consumer, e: EdgeRef) =>
  `${c.app}/${c.stage} reads output \`${e.key}\` of ${e.app}/${e.stage}`;

/** The key `resolveCrossOutputs` hands each value under: identical to the framework's `outputKey`. */
const edgeKey = (e: EdgeRef) => `${e.app}/${e.stage}#${e.key}`;

/**
 * Resolve every declared edge from the store, once per producing stage.
 * Returns `{ "<app>/<stage>#<key>": value }` as strings. Throws on the first
 * edge that cannot be read, naming the consumer, the producer and the key.
 */
export async function resolveCrossOutputs(
  consumer: Consumer,
  edges: readonly EdgeRef[],
  store: OutputsStore,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const docs = new Map<string, StoredOutputs | undefined>();
  for (const e of edges) {
    const where = describeEdge(consumer, e);
    if (e.accountId !== undefined && e.accountId !== consumer.accountId)
      throw new Error(
        `${where}: rule ${SAME_STATE_ACCOUNT} — that edge names state account ${e.accountId}, but ${consumer.app} keeps its state in ${consumer.accountId}. One state account is one trust domain; an app reads only outputs held in its own.`,
      );
    if (store.accountId !== consumer.accountId)
      throw new Error(
        `${where}: rule ${SAME_STATE_ACCOUNT} — the store is account ${store.accountId}, not ${consumer.app}'s ${consumer.accountId}`,
      );
    const id = `${e.app}/${e.stage}`;
    if (!docs.has(id)) docs.set(id, await store.get(e.app, e.stage));
    const doc = docs.get(id);
    if (!doc)
      throw new Error(
        `${where}, but ${id} has published no outputs in this state account: deploy ${id} first (\`orchestrator infra deploy --stage ${e.stage}\` in its repository)`,
      );
    if (doc.accountId !== consumer.accountId)
      throw new Error(
        `${where}: rule ${SAME_STATE_ACCOUNT} — the outputs of ${id} were written into account ${doc.accountId}, not ${consumer.accountId}`,
      );
    if (!Object.prototype.hasOwnProperty.call(doc.outputs, e.key))
      throw new Error(
        `${where}, but ${id} has no output \`${e.key}\` (it publishes: ${Object.keys(doc.outputs).sort().join(", ") || "nothing"})`,
      );
    const v = doc.outputs[e.key];
    if (
      typeof v !== "string" &&
      typeof v !== "number" &&
      typeof v !== "boolean"
    )
      throw new Error(
        `${where}, but \`${e.key}\` of ${id} is not a plain value (a string, number or boolean)`,
      );
    out[edgeKey(e)] = String(v);
  }
  return out;
}

export interface PublishInput {
  app: string;
  stage: string;
  accountId: string;
  /** What `run()` returned (the engine's `readOutputs`, already without the binary's `_` keys). */
  outputs: Record<string, unknown>;
  /** The stored credentials: values (never to appear in an output) and names (never to BE an output). */
  credentials: readonly { name: string; value: string }[];
}

/**
 * The document to publish, or a refusal: no output may carry a stored
 * credential's value or be named for one, and the reserved `__env` never goes.
 */
export function publishable(i: PublishInput): StoredOutputs {
  const outputs = Object.fromEntries(
    Object.entries(i.outputs).filter(([k]) => !k.startsWith("_")),
  );
  assertNoSecretOutputs(
    outputs,
    i.credentials.map((c) => c.value),
  );
  const names = new Set(i.credentials.map((c) => c.name.toLowerCase()));
  const named = Object.keys(outputs).filter((k) => names.has(k.toLowerCase()));
  if (named.length)
    throw new Error(
      `output(s) ${named.join(", ")} of ${i.app}/${i.stage} are named for a stored secret: a secret is never published, so another app could not read it`,
    );
  return {
    version: 1,
    app: i.app,
    stage: i.stage,
    accountId: i.accountId,
    outputs,
  };
}

export interface OutputEdge extends EdgeRef {
  /** True when the config lists it in `dependsOn`; false for a `.output(…)` call with no declaration (it fails at run time). */
  declared: boolean;
}

/** `src` with comments blanked (same length), strings kept: a commented-out edge is not an edge. */
function blankComments(src: string): string {
  const out: string[] = [];
  const blank = (c: string) => (c === "\n" ? "\n" : " ");
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") {
        out.push(" ");
        i++;
      }
    } else if (c === "/" && n === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(blank(src[i]!));
        i++;
      }
      if (i < src.length) {
        out.push(" ", " ");
        i += 2;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      out.push(c);
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") {
          out.push(src[i]!);
          i++;
        }
        out.push(src[i] ?? "");
        i++;
      }
      out.push(src[i] ?? "");
      i++;
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}

/** The index of the bracket closing the one at `open`, skipping strings; -1 when unbalanced. */
function closing(src: string, open: number): number {
  const pairs: Record<string, string> = { "[": "]", "{": "}" };
  const want = pairs[src[open]!]!;
  const kind = src[open]!;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
    } else if (c === kind) depth++;
    else if (c === want && --depth === 0) return i;
  }
  return -1;
}

const LITERAL = (prop: string) =>
  new RegExp(
    `(?:^|[\\s,{])${prop}\\s*:\\s*(["'\`])((?:(?!\\1)[^\\\\\\n$])*)\\1`,
  );

/**
 * The cross-app outputs a config reads, found in its TEXT (no bundling, no
 * run): every object in a `dependsOn: [...]` list whose `app`, `stage` and
 * `key` are string literals, plus every `.output("app", "stage", "key")` call
 * with literal arguments. Sorted, de-duplicated; what `orchestrator doctor`
 * prints as the dependency graph.
 */
export function listOutputEdges(configText: string): OutputEdge[] {
  const src = blankComments(configText);
  const found = new Map<string, OutputEdge>();
  const add = (e: EdgeRef, declared: boolean) => {
    const k = edgeKey(e);
    const had = found.get(k);
    found.set(k, {
      ...e,
      ...(had?.accountId ? { accountId: had.accountId } : {}),
      declared: declared || (had?.declared ?? false),
    });
  };

  for (const m of src.matchAll(/\bdependsOn\s*:\s*\[/g)) {
    const open = m.index! + m[0].length - 1;
    const end = closing(src, open);
    if (end < 0) continue;
    const list = src.slice(open + 1, end);
    for (let i = 0; i < list.length; i++) {
      if (list[i] !== "{") continue;
      const stop = closing(list, i);
      if (stop < 0) break;
      const body = list.slice(i + 1, stop);
      const get = (p: string) => LITERAL(p).exec(body)?.[2];
      const app = get("app");
      const stage = get("stage");
      const key = get("key");
      const accountId = get("accountId");
      if (app && stage && key)
        add({ app, stage, key, ...(accountId ? { accountId } : {}) }, true);
      i = stop;
    }
  }

  const call =
    /\.output\(\s*(["'])([a-z][a-z0-9-]*)\1\s*,\s*(["'])([a-z][a-z0-9-]*)\3\s*,\s*(["'])([A-Za-z][A-Za-z0-9_]*)\5\s*\)/g;
  for (const m of src.matchAll(call))
    add({ app: m[2]!, stage: m[4]!, key: m[6]! }, false);

  return [...found.values()].sort((a, b) =>
    edgeKey(a) < edgeKey(b) ? -1 : edgeKey(a) > edgeKey(b) ? 1 : 0,
  );
}
