// How often something may be done: a sliding window per key, counted in the one Auth object, so it is shared by every
// isolate and survives a restart.
import { row, rows } from "../shared/sql.ts";
import { Store } from "./store.ts";

export interface RateLimit {
  readonly limit: number;
  readonly window_ms: number;
}
/** Counted (`id` gives it back), or over the limit for so many seconds. */
export type RateHit =
  | { ok: true; id: number }
  | { ok: false; retry_after_s: number };

export class RateLimitStore extends Store {
  async hit(key: string, { limit, window_ms }: RateLimit): Promise<RateHit> {
    const now = Date.now();
    rows(
      this.sql,
      "DELETE FROM rate_hits WHERE key = ? AND at <= ?",
      key,
      now - window_ms,
    );
    const { n, oldest } = row<{ n: number; oldest: number | null }>(
      this.sql,
      "SELECT COUNT(*) AS n, MIN(at) AS oldest FROM rate_hits WHERE key = ?",
      key,
    );
    if (n >= limit)
      return {
        ok: false,
        retry_after_s: Math.max(
          1,
          Math.ceil(((oldest ?? now) + window_ms - now) / 1000),
        ),
      };
    const { id } = row<{ id: number }>(
      this.sql,
      "INSERT INTO rate_hits (key, at, until) VALUES (?, ?, ?) RETURNING rowid AS id",
      key,
      now,
      now + window_ms,
    );
    await this.host.arm(now);
    return { ok: true, id };
  }

  /** Gives a hit back: what it counted did not happen. */
  release(key: string, id: number): void {
    rows(
      this.sql,
      "DELETE FROM rate_hits WHERE key = ? AND rowid = ?",
      key,
      id,
    );
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(until) + 1000 AS at FROM rate_hits",
    ).at;
  }

  override sweep(now: number): void {
    rows(this.sql, "DELETE FROM rate_hits WHERE until <= ?", now);
  }
}
