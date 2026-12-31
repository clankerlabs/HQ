import * as fs from "node:fs";
import * as yaml from "yaml";
import { sha256 } from "../shared/values.ts";
import { hostSpecPath } from "../host/spec-file.ts";
import { openState } from "../host/state.ts";
import { secretStoreOf } from "../host/secrets.ts";
import type { HostEngineDeps } from "../host/deps.ts";
import { FALLBACK_STAGE } from "../infra/secret-store.ts";
import { stateFor } from "../infra/state.ts";
import type { StateObjects } from "../providers/state/objects.ts";
import type {
  StateBackend,
  StateBackendName,
} from "../providers/state/types.ts";
import { HostSpecSchema, type HostSpec } from "../schema/host.ts";
import { phase } from "../host/phase.ts";
import { decrypt, encrypt } from "./age.ts";
import { stateMoveLifecycle } from "./move-lifecycle.ts";

/**
 * A host's state, carried from the place it ran in to another (docs/state.md).
 *
 *   - `state export` reads the host's objects from its backend and writes ONE file sealed to the
 *     recipients' age keys: nobody without one of their identities reads a byte of it.
 *   - `state import` opens such a file with an identity and writes the objects into the backend
 *     the host spec names, here.
 *   - `state move` is the two without the file: from the backend the spec names to another, then
 *     the spec's `state` block is rewritten.
 *
 * What a host's state is: the infrastructure program's state of the host's stage, the passphrase and the
 * encrypted stored values, and the app's fallback passphrase and values. Not the history and never a lock: a locked state is refused,
 * since a run holds it or was killed while it held it. This copies them byte for byte and checks each against its digest.
 *
 * Every write is all or nothing: an object the target already holds with other bytes refuses the
 * whole import before anything is written. And every copy is proved by reading the secret names
 * back from the target.
 */

/** The file's format, inside the seal. */
const BUNDLE_FORMAT = "hq-state/1";

/** Where the parts of a host's state are kept in a home. */
const STATES = ".pulumi/stacks";
const KINDS = [STATES, "passphrase", "secret"] as const;
/** Says which layout a home's states are in: it travels with them. */
const LAYOUT = ".pulumi/meta.yaml";
/** The kinds that also keep an app-wide `_fallback` object. */
const FALLBACK_KINDS = new Set(["passphrase", "secret"]);

export interface StateItem {
  key: string;
  data: Buffer;
}

interface BundleObject {
  key: string;
  sha256: string;
  data: string;
}

interface StateBundle {
  format: typeof BUNDLE_FORMAT;
  host: string;
  app: string;
  stage: string;
  /** The backend it was exported from. */
  backend: StateBackendName;
  exportedAt: string;
  /** The stored secret names (never a value), when the secrets live beside the state. */
  secretNames?: string[];
  objects: BundleObject[];
}

/** Whether `key` is one of the host's objects (not history, not a lock). */
export function isHostObject(key: string, app: string, stage: string): boolean {
  if (key === LAYOUT) return true;
  for (const kind of KINDS) {
    const prefix = `${kind}/${app}/`;
    if (!key.startsWith(prefix)) continue;
    const name = key.slice(prefix.length);
    if (name === stage || name === `${stage}.json`) return true;
    if (FALLBACK_KINDS.has(kind) && name === FALLBACK_STAGE) return true;
  }
  return false;
}

/** The host's objects from a home, refused when locked, empty, or missing the key to its secrets. */
export async function readHostState(
  objects: StateObjects,
  app: string,
  stage: string,
): Promise<StateItem[]> {
  const locks = await objects.list(
    `.pulumi/locks/organization/${app}/${stage}/`,
  );
  if (locks.length)
    throw new Error(
      `the state of ${app}/${stage} in ${objects.where} is locked (${locks.map((l) => l.key).join(", ")}): a run holds it, or was killed while it held it. Let the run end, or clear the lock with \`hq infra unlock\`, then try again`,
    );
  const items: StateItem[] = [];
  for (const kind of KINDS)
    for (const { key } of await objects.list(`${kind}/${app}/`)) {
      if (!isHostObject(key, app, stage)) continue;
      const data = await objects.get(key);
      if (data) items.push({ key, data });
    }
  const layout = await objects.get(LAYOUT);
  if (items.length && layout) items.push({ key: LAYOUT, data: layout });
  if (!items.length)
    throw new Error(
      `${objects.where} holds no state for ${app}/${stage}: nothing to carry`,
    );
  const has = (k: string) => items.some((i) => i.key === k);
  for (const name of [stage, FALLBACK_STAGE]) {
    const encrypted = [
      `secret/${app}/${name}`,
      `${STATES}/${app}/${name}.json`,
    ];
    if (encrypted.some(has) && !has(`passphrase/${app}/${name}`))
      throw new Error(
        `${objects.where} holds ${encrypted.filter(has).join(" and ")} but not passphrase/${app}/${name}, the key that decrypts them: refusing to carry a state nobody could open`,
      );
  }
  return items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Write the items into a home, all or nothing: an object that is there with the same bytes is
 * left as it is; one that is there with other bytes refuses the whole write before anything is
 * written (an import never overwrites a state).
 */
async function writeHostState(
  objects: StateObjects,
  items: readonly StateItem[],
): Promise<{ written: string[]; unchanged: string[] }> {
  const written: string[] = [];
  const unchanged: string[] = [];
  const conflicts: string[] = [];
  for (const item of items) {
    const there = await objects.get(item.key);
    if (!there) written.push(item.key);
    else if (there.equals(item.data)) unchanged.push(item.key);
    else conflicts.push(item.key);
  }
  if (conflicts.length)
    throw new Error(
      `${objects.where} already holds other bytes for ${conflicts.join(", ")}: nothing was written. A state is never overwritten; remove that state first (it is a host of its own), or carry this one to another backend`,
    );
  for (const item of items)
    if (written.includes(item.key)) await objects.put(item.key, item.data);
  return { written, unchanged };
}

export interface TransferOptions {
  /** The object API's fetch (a bucket backend); absent, the global one. Tests inject a fake. */
  objectsFetch?: typeof fetch;
}

type Deps = Pick<HostEngineDeps, "env" | "fetch" | "infra" | "root"> &
  Partial<Pick<HostEngineDeps, "now" | "log">>;

/** The stored secret names, when the secrets are kept beside the state (`secrets.provider: orchestrator`). */
async function secretNames(
  spec: HostSpec,
  deps: Deps,
  state: StateBackend,
): Promise<string[] | undefined> {
  if (spec.secrets.provider !== "orchestrator") return undefined;
  return [...(await secretStoreOf(spec, deps, state).list())].sort();
}

/** Every name of `want` that `got` lacks. */
const missingNames = (want: readonly string[], got: readonly string[]) =>
  want.filter((n) => !got.includes(n));

function objectsOf(state: StateBackend, o: TransferOptions): StateObjects {
  return state.objects(o.objectsFetch ? { fetch: o.objectsFetch } : {});
}

export interface ExportResult {
  file: Buffer;
  keys: string[];
  secretNames: string[] | undefined;
  from: string;
}

/** The host's state, sealed to `recipients` (age). */
export async function exportState(
  spec: HostSpec,
  deps: Deps,
  recipients: readonly string[],
  o: TransferOptions = {},
): Promise<ExportResult> {
  const state = await openState(spec, deps);
  const objects = objectsOf(state, o);
  const items = await readHostState(objects, state.app, state.stage);
  const names = await secretNames(spec, deps, state);
  const bundle: StateBundle = {
    format: BUNDLE_FORMAT,
    host: spec.id,
    app: state.app,
    stage: state.stage,
    backend: state.backend,
    exportedAt: (deps.now ?? (() => new Date()))().toISOString(),
    ...(names ? { secretNames: names } : {}),
    objects: items.map((i) => ({
      key: i.key,
      sha256: sha256(i.data),
      data: i.data.toString("base64"),
    })),
  };
  return {
    file: encrypt(Buffer.from(JSON.stringify(bundle)), [...recipients]),
    keys: items.map((i) => i.key),
    secretNames: names,
    from: state.describe(),
  };
}

/** A sealed file's bundle, opened and checked against the host it is imported for. */
function openBundle(
  file: Buffer,
  identities: readonly string[],
  spec: HostSpec,
  state: Pick<StateBackend, "app" | "stage">,
): { bundle: StateBundle; items: StateItem[] } {
  const text = decrypt(file, [...identities]).toString("utf8");
  let bundle: StateBundle;
  try {
    bundle = JSON.parse(text) as StateBundle;
  } catch {
    throw new Error("the file opened, but what it holds is not a host's state");
  }
  if (bundle.format !== BUNDLE_FORMAT || !Array.isArray(bundle.objects))
    throw new Error(
      `the file holds ${String(bundle.format)}, not ${BUNDLE_FORMAT}: it was not written by \`hq state export\` of this engine`,
    );
  if (
    bundle.host !== spec.id ||
    bundle.app !== state.app ||
    bundle.stage !== state.stage
  )
    throw new Error(
      `the file holds the state of host ${bundle.host} (${bundle.app}/${bundle.stage}), not of host ${spec.id} (${state.app}/${state.stage}): import it with that host's spec`,
    );
  const items = bundle.objects.map((b) => {
    const data = Buffer.from(b.data, "base64");
    if (sha256(data) !== b.sha256)
      throw new Error(`${b.key} in the file does not match its digest`);
    if (!isHostObject(b.key, bundle.app, bundle.stage))
      throw new Error(`${b.key} in the file is not an object of the host`);
    return { key: b.key, data };
  });
  return { bundle, items };
}

export interface ImportResult {
  written: string[];
  unchanged: string[];
  secretNames: string[] | undefined;
  into: string;
  bundle: Omit<StateBundle, "objects">;
}

/** A sealed file's state, written into the backend the spec names, and read back. */
export async function importState(
  spec: HostSpec,
  deps: Deps,
  file: Buffer,
  identities: readonly string[],
  o: TransferOptions = {},
): Promise<ImportResult> {
  const state = await openState(spec, deps);
  const { bundle, items } = openBundle(file, identities, spec, state);
  const result = await writeHostState(objectsOf(state, o), items);
  const names = await secretNames(spec, deps, state);
  if (bundle.secretNames && names) {
    const missing = missingNames(bundle.secretNames, names);
    if (missing.length)
      throw new Error(
        `the state was written to ${state.describe()}, but these secret names do not read back from it: ${missing.join(", ")}`,
      );
  }
  const { objects: _objects, ...meta } = bundle;
  return {
    ...result,
    secretNames: names,
    into: state.describe(),
    bundle: meta,
  };
}

export interface MoveTarget {
  backend: StateBackendName;
  /** `r2`: the account that holds the state bucket. */
  accountId?: string | undefined;
  /** `s3`: the bucket and its region. */
  region?: string | undefined;
  bucket?: string | undefined;
}

export interface MoveResult {
  written: string[];
  unchanged: string[];
  secretNames: string[] | undefined;
  from: string;
  to: string;
  specFile: string;
}

/** The spec file's text with its `state` block for `to`; comments and the rest kept. */
export function rewriteStateBlock(text: string, to: MoveTarget): string {
  const doc = yaml.parseDocument(text);
  if (!doc.hasIn(["state"])) throw new Error("the host spec has no `state`");
  doc.setIn(["state", "backend"], to.backend);
  for (const k of ["accountId", "region", "bucket", "oidc"])
    doc.deleteIn(["state", k]);
  for (const k of ["accountId", "region", "bucket"] as const)
    if (to[k]) doc.setIn(["state", k], to[k]);
  return doc.toString();
}

/**
 * The host's state from the backend its spec names to `to`, proved by the secret names read back
 * from the target, then the spec's `state` block rewritten. The source is left as it was: removing
 * it is the owner's step, once the host runs from the target.
 */
export async function moveState(
  spec: HostSpec,
  deps: Deps,
  hostRef: string,
  to: MoveTarget,
  o: TransferOptions = {},
): Promise<MoveResult> {
  // The order is the lifecycle's (`move-lifecycle.ts`): the spec is rewritten last, once the copy is proved.
  const run = phase(stateMoveLifecycle);
  const from = await openState(spec, deps);
  // The target spec is the rewritten file, checked before anything is copied.
  run.fire("plan");
  const specFile = hostSpecPath(hostRef, deps.root);
  const text = rewriteStateBlock(fs.readFileSync(specFile, "utf8"), to);
  const parsed = HostSpecSchema.safeParse(yaml.parse(text));
  if (!parsed.success)
    throw new Error(
      `host ${spec.id} cannot keep its state in ${to.backend} as asked: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  const moved = parsed.data;
  const target = stateFor(moved, deps.env);
  if (target.backendUrl === from.backendUrl)
    throw new Error(
      `host ${spec.id} already keeps its state in ${target.describe()}: nothing to move`,
    );
  run.fire("prepare");
  await target.prepare?.({ fetch: deps.fetch });
  run.fire("read");
  const items = await readHostState(objectsOf(from, o), from.app, from.stage);
  const before = await secretNames(spec, deps, from);
  run.fire("write");
  const result = await writeHostState(objectsOf(target, o), items);
  run.fire("verify");
  const after = await secretNames(moved, deps, target);
  if (before && after) {
    const missing = missingNames(before, after);
    if (missing.length)
      throw new Error(
        `the state was copied to ${target.describe()}, but these secret names do not read back from it: ${missing.join(", ")}. The host spec was not changed; it still names ${from.describe()}`,
      );
  }
  run.fire("switch");
  fs.writeFileSync(specFile, text);
  return {
    ...result,
    secretNames: after,
    from: from.describe(),
    to: target.describe(),
    specFile,
  };
}
