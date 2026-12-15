import type { SecretMeta } from "../providers/secrets/types.js";
import type { InfraDriver } from "./driver.js";
import { decodeSecretName, encodeSecretName } from "./names.js";

/**
 * THE RECORD OF A STORED VALUE: when it was stored, by what and through which verb. NON-SECRET by
 * construction: it holds `storedAt`, `by` and `source` and nothing else, never the value, a hash of
 * it or its length, so an agent may read it (`secrets list --stale`) and a log may carry it.
 *
 * The store holds one string per name and nothing beside it (no tags, no version times), so the
 * record is a SECOND ENTRY of the same encrypted store, under a name no engine name can have: every
 * encoded engine name starts with `S` (names.ts), a record's starts with `Meta`. No new service, no
 * new credential. It is written right after the value, in the same place (the stage's own values or
 * the app-wide fallback), so a read of the store (`listSecrets`) returns both and the stage's own
 * wins over the fallback for the record as it does for the value.
 *
 * A value stored before this existed has no record. That is "unknown age", never "stale".
 */

const PREFIX = "Meta";

/** The store name of `name`'s record. */
export function metaStoredName(name: string): string {
  return `${PREFIX}${encodeSecretName(name)}`;
}

/** The engine name a record's store name belongs to, or undefined for a name that is not a record's. */
function decodeMetaStoredName(stored: string): string | undefined {
  return stored.startsWith(PREFIX)
    ? decodeSecretName(stored.slice(PREFIX.length))
    : undefined;
}

/** Who stored it: the workflow run when the engine runs in one, else a person at a terminal. The run id is digits or it is not trusted. */
export function byFromEnv(env: NodeJS.ProcessEnv): string {
  const run = env.GITHUB_RUN_ID;
  return run && /^\d{1,20}$/.test(run) ? `workflow:${run}` : "local";
}

/** The record's text for a write now. Exactly three fields: nothing derived from the value can be added here. */
function metaText(o: {
  source: string;
  env: NodeJS.ProcessEnv;
  now: Date;
}): string {
  return JSON.stringify({
    storedAt: o.now.toISOString(),
    by: byFromEnv(o.env),
    source: o.source,
  });
}

/** A record read back, or undefined when the text is not one (damaged or foreign: treated as no record). */
export function parseMeta(name: string, text: string): SecretMeta | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const { storedAt, by, source } = v as Record<string, unknown>;
  if (
    typeof storedAt !== "string" ||
    Number.isNaN(Date.parse(storedAt)) ||
    typeof by !== "string" ||
    typeof source !== "string"
  )
    return undefined;
  return { name, storedAt, by, source };
}

/** Every record in a store listing (stored name → text), by engine name. */
export function metasOf(
  stored: Readonly<Record<string, string>>,
): Record<string, SecretMeta> {
  const out: Record<string, SecretMeta> = {};
  for (const [k, text] of Object.entries(stored)) {
    const name = decodeMetaStoredName(k);
    if (name === undefined) continue;
    const m = parseMeta(name, text);
    if (m) out[name] = m;
  }
  return out;
}

/** Whole days from `storedAt` to `now`; a clock behind the record is 0, never negative. */
export function ageDays(storedAt: string, now: Date): number {
  const ms = now.getTime() - Date.parse(storedAt);
  return ms <= 0 ? 0 : Math.floor(ms / 86_400_000);
}

/** Write `name`'s record beside its value (same stage, or the fallback). The caller has stored the value already. */
export async function recordStored(
  driver: InfraDriver,
  name: string,
  o: {
    source: string;
    env: NodeJS.ProcessEnv;
    now: Date;
    fallback?: boolean;
  },
): Promise<void> {
  await driver.setSecret(metaStoredName(name), metaText(o), {
    ...(o.fallback ? { fallback: true } : {}),
  });
}

/** `recordStored`, where a failed record write is a warning (the value is stored and stays so), never the value. */
export async function recordStoredOrWarn(
  driver: InfraDriver,
  name: string,
  o: Parameters<typeof recordStored>[2],
  warn: (line: string) => void,
): Promise<void> {
  try {
    await recordStored(driver, name, o);
  } catch {
    warn(
      `warning: could not record when ${name} was stored (the value is stored)`,
    );
  }
}
