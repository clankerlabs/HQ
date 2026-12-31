import {
  ALIAS,
  CLIENT_ID,
  aliasKey,
  parseRecord,
  registryKey,
  type ClientRecord,
} from "../contract.ts";
import type { KvLike } from "./types.ts";

/** How long a read of the registry is reused inside one isolate. */
export const REGISTRY_TTL_MS = 30_000;
const MAX_ENTRIES = 1000;

interface Entry<T> {
  value: T;
  at: number;
}

/**
 * The registry, read through a short in-isolate cache. A record that does not
 * parse is treated as absent (and the next deploy of that client fixes it); an
 * absent record is cached too, so a flood of unknown ids costs one read each
 * 30 seconds.
 */
export class Registry {
  private records = new Map<string, Entry<ClientRecord | null>>();
  private aliases = new Map<string, Entry<string | null>>();
  /** Per record value: things derived from it (an opened secret), dropped with it. */
  private derived = new WeakMap<ClientRecord, Map<string, Promise<unknown>>>();

  private now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async record(kv: KvLike, clientId: string): Promise<ClientRecord | null> {
    if (!CLIENT_ID.test(clientId)) return null;
    return this.cached(this.records, clientId, async () => {
      const raw = await kv.get(registryKey(clientId));
      if (raw === null) return null;
      try {
        const record = parseRecord(JSON.parse(raw));
        return record.clientId === clientId ? record : null;
      } catch {
        return null;
      }
    });
  }

  async clientForAlias(kv: KvLike, alias: string): Promise<string | null> {
    if (!ALIAS.test(alias)) return null;
    return this.cached(this.aliases, alias, async () => {
      const raw = await kv.get(aliasKey(alias));
      const id = raw?.trim() ?? null;
      return id && CLIENT_ID.test(id) ? id : null;
    });
  }

  /** A value computed once per cached record (e.g. its opened captcha secret). */
  derive<T>(
    record: ClientRecord,
    name: string,
    make: () => Promise<T>,
  ): Promise<T> {
    let m = this.derived.get(record);
    if (!m) this.derived.set(record, (m = new Map()));
    let p = m.get(name) as Promise<T> | undefined;
    if (!p) {
      p = make();
      p.catch(() => m!.delete(name));
      m.set(name, p);
    }
    return p;
  }

  private async cached<T>(
    map: Map<string, Entry<T>>,
    key: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const t = this.now();
    const hit = map.get(key);
    if (hit && t - hit.at < REGISTRY_TTL_MS) return hit.value;
    const value = await load();
    map.delete(key);
    map.set(key, { value, at: t });
    if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string);
    return value;
  }
}
