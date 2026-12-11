/**
 * `orchestrator infra worker inspect`: what the Cloudflare account holds for a
 * repository's Workers TODAY, read before anything is declared or imported.
 *
 * Moving Workers that `wrangler` deploys onto `orchestrator.Worker` starts with an
 * inventory, and the one fact the
 * declaration cannot be written without is the live Durable Object migration
 * tag: the component sends only the steps after `adoptedTag`, with `oldTag` set,
 * and the account refuses the upload when the live tag differs. This verb reads
 * it, from the account's list-scripts endpoint (the provider's typed schema for
 * it carries `migration_tag`, `compatibility_date`, the routes and, per exported
 * class, the storage kind).
 *
 * It only GETs. It prints names, tags, flags, class names and route patterns:
 * no binding, no secret, no script body. The token is the stage's stored
 * Cloudflare token; it is never printed and never leaves the Authorization
 * header.
 */

const API = "https://api.cloudflare.com/client/v4";

interface WorkerExportInfo {
  name: string;
  type: string;
  storage: string;
}

interface InspectedWorker {
  name: string;
  /** The tag of the Durable Object migration most recently applied, "" when none. */
  migrationTag: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  handlers: string[];
  /** Every exported class the account reports, with its storage kind where it has one. */
  exports: WorkerExportInfo[];
  /** The exported classes that are Durable Objects (a storage kind, or a durable type). */
  durableObjects: WorkerExportInfo[];
  routes: string[];
  modifiedOn: string;
}

interface InspectedDomain {
  hostname: string;
  service: string;
  environment: string;
}

export interface WorkerInspection {
  account: string;
  workers: InspectedWorker[];
  customDomains: InspectedDomain[];
  /** Requested names the account does not hold. */
  missing: string[];
  /** What could not be read, in words: never an error that hides the rest. */
  notes: string[];
}

export interface InspectInput {
  accountId: string;
  token: string;
  /** Script names to keep; absent or empty means every script of the account. */
  only?: readonly string[];
  fetch?: typeof fetch;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** One GET; the answer's `result`, or an Error naming the status and Cloudflare's own messages. */
async function get(
  url: string,
  token: string,
  f: typeof fetch,
): Promise<unknown> {
  const res = await f(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const messages =
    isObj(body) && Array.isArray(body.errors)
      ? body.errors
          .map((e) => (isObj(e) ? str(e.message) : ""))
          .filter(Boolean)
          .join("; ")
      : "";
  if (!res.ok || (isObj(body) && body.success === false)) {
    const hint =
      res.status === 401 || res.status === 403
        ? " (the token needs Workers Scripts: Read on this account)"
        : "";
    throw new Error(
      `Cloudflare answered HTTP ${res.status}${messages ? `: ${messages}` : ""}${hint}`,
    );
  }
  return isObj(body) ? body.result : undefined;
}

/** A script's exported classes: an object keyed by class name, or a list of `{name, …}`. */
function parseExports(v: unknown): WorkerExportInfo[] {
  const rows: [string, Record<string, unknown>][] = [];
  if (Array.isArray(v)) {
    for (const o of v) if (isObj(o)) rows.push([str(o.name), o]);
  } else if (isObj(v)) {
    for (const [k, o] of Object.entries(v)) if (isObj(o)) rows.push([k, o]);
  }
  return rows
    .map(([name, o]) => ({
      name,
      type: str(o.type),
      storage: str(o.storage),
    }))
    .filter((e) => e.name !== "")
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseWorker(o: Record<string, unknown>): InspectedWorker {
  const exports = parseExports(o.exports);
  return {
    name: str(o.id),
    migrationTag: str(o.migration_tag),
    compatibilityDate: str(o.compatibility_date),
    compatibilityFlags: strs(o.compatibility_flags),
    handlers: strs(o.handlers),
    exports,
    durableObjects: exports.filter(
      (e) => e.storage !== "" || /durable/i.test(e.type),
    ),
    routes: Array.isArray(o.routes)
      ? o.routes
          .map((r) => (isObj(r) ? str(r.pattern) : ""))
          .filter(Boolean)
          .sort()
      : [],
    modifiedOn: str(o.modified_on),
  };
}

export async function inspectWorkers(
  i: InspectInput,
): Promise<WorkerInspection> {
  const f = i.fetch ?? fetch;
  const account = encodeURIComponent(i.accountId);
  const only = new Set(i.only ?? []);
  const notes: string[] = [];

  const listed = await get(
    `${API}/accounts/${account}/workers/scripts`,
    i.token,
    f,
  );
  const all = (Array.isArray(listed) ? listed : [])
    .filter(isObj)
    .map(parseWorker)
    .filter((w) => w.name !== "")
    .sort((a, b) => a.name.localeCompare(b.name));
  const workers = only.size ? all.filter((w) => only.has(w.name)) : all;
  const held = new Set(all.map((w) => w.name));
  const missing = [...only].filter((n) => !held.has(n)).sort();

  let customDomains: InspectedDomain[] = [];
  try {
    const domains = await get(
      `${API}/accounts/${account}/workers/domains`,
      i.token,
      f,
    );
    const names = new Set(workers.map((w) => w.name));
    customDomains = (Array.isArray(domains) ? domains : [])
      .filter(isObj)
      .map((d) => ({
        hostname: str(d.hostname),
        service: str(d.service),
        environment: str(d.environment),
      }))
      .filter((d) => d.hostname !== "" && names.has(d.service))
      .sort((a, b) => a.hostname.localeCompare(b.hostname));
  } catch (e) {
    notes.push(`custom domains were not read: ${(e as Error).message}`);
  }

  return { account: i.accountId, workers, customDomains, missing, notes };
}

/** The text a person reads: one block per script, then the domains, the gaps and the notes. */
export function renderWorkerInspection(r: WorkerInspection): string[] {
  const out: string[] = [];
  if (!r.workers.length) out.push("no Worker scripts matched in this account");
  for (const w of r.workers) {
    // A migration tag exists only where a Durable Object migration was applied,
    // so it is the signal even when the classes are not listed (see below).
    const durable = w.durableObjects.length > 0 || w.migrationTag !== "";
    out.push(
      `${w.name}${durable ? "  (Durable Objects: needs the migration tag below)" : ""}`,
    );
    out.push(
      `  migration tag: ${w.migrationTag || "(none: no Durable Object migration applied)"}`,
    );
    out.push(`  compatibility date: ${w.compatibilityDate || "(unset)"}`);
    if (w.compatibilityFlags.length)
      out.push(`  compatibility flags: ${w.compatibilityFlags.join(", ")}`);
    if (w.handlers.length) out.push(`  handlers: ${w.handlers.join(", ")}`);
    if (w.durableObjects.length)
      out.push(
        `  Durable Object classes: ${w.durableObjects
          .map((d) => `${d.name}${d.storage ? ` (${d.storage})` : ""}`)
          .join(", ")}`,
      );
    else if (w.migrationTag !== "")
      out.push(
        "  Durable Object classes: not reported by this endpoint; take them from the wrangler migration history",
      );
    if (w.routes.length) out.push(`  routes: ${w.routes.join(", ")}`);
    if (w.modifiedOn) out.push(`  last modified: ${w.modifiedOn}`);
  }
  if (r.customDomains.length) {
    out.push("custom domains:");
    for (const d of r.customDomains)
      out.push(
        `  ${d.hostname} -> ${d.service}${d.environment ? ` (${d.environment})` : ""}`,
      );
  }
  for (const m of r.missing)
    out.push(`not found in the account: ${m} (check the script name)`);
  for (const n of r.notes) out.push(`note: ${n}`);
  return out;
}
