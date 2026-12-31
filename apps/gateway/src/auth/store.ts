// What the parts of the Auth object (src/auth/object.ts) have in common. Each keeps its own tables and is reached by a
// typed call: `authStore(env).tokens.verify(token)`.
import { RpcTarget } from "cloudflare:workers";
import type { Env } from "../shared/env.ts";

/** The object a part belongs to. */
export interface StoreHost {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  /** Sets the object's one alarm to the earliest moment any part needs it. */
  arm(now?: number): Promise<void>;
}

export abstract class Store extends RpcTarget {
  protected readonly host: StoreHost;
  protected readonly sql: SqlStorage;
  constructor(host: StoreHost) {
    super();
    this.host = host;
    this.sql = host.storage.sql;
  }

  /** When this part needs the alarm next (ms), or null. Every table with rows that expire is counted here. */
  abstract nextDue(): number | null;
  /** The alarm: what expired goes, what is due is done. */
  abstract sweep(now: number): void | Promise<void>;
}
