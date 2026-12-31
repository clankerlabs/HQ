// What the Auth object keeps for peers: the `jti` of a token that changed something, until its `exp` (a replayed write is
// refused; a read is harmless and is not tracked), and one counter per (peer, what): `in:ok`, `in:<reason of a refusal>`,
// `out:ok`, `out:<reason>`, with the time of the last and a short detail. That is what `GET /peers` shows and what an
// operator looks at when a peer stops working. No token, no key and no body is ever written here. A peer's answers about
// its teams are kept with every other answer about a person (src/auth/people.ts).
import { Store } from "../auth/store.ts";
import { row, rows } from "../shared/sql.ts";

/** The most replay rows one peer may hold at once: a peer that writes faster than this is refused, not remembered. */
const JTI_MAX_PER_PEER = 20_000;
/** The most `what` counters one peer holds (the reasons are a short fixed list; this is a bound, not a design). */
const STATS_MAX_PER_PEER = 64;

export type PeerCounter = {
  peer: string;
  what: string;
  n: number;
  last_at: number;
  detail: string | null;
};

export class PeerStore extends Store {
  /** Takes a token that changes something: "replayed" when it was used before, "full" when the peer holds too many. */
  async take(
    peer: string,
    jti: string,
    exp: number,
  ): Promise<"fresh" | "replayed" | "full"> {
    const now = Date.now();
    this.sweep(now);
    if (
      row<{ n: number }>(
        this.sql,
        "SELECT COUNT(*) AS n FROM peer_jti WHERE peer = ?",
        peer,
      ).n >= JTI_MAX_PER_PEER
    )
      return "full";
    const taken = rows(
      this.sql,
      "INSERT INTO peer_jti (peer, jti, exp) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING jti",
      peer,
      jti,
      exp,
    );
    await this.host.arm(now);
    return taken.length === 1 ? "fresh" : "replayed";
  }

  /** Counts one thing about a peer. */
  note(peer: string, what: string, detail?: string): void {
    const known =
      rows(
        this.sql,
        "SELECT 1 AS k FROM peer_stats WHERE peer = ? AND what = ?",
        peer,
        what,
      ).length > 0;
    if (
      !known &&
      row<{ n: number }>(
        this.sql,
        "SELECT COUNT(*) AS n FROM peer_stats WHERE peer = ?",
        peer,
      ).n >= STATS_MAX_PER_PEER
    )
      return;
    rows(
      this.sql,
      `INSERT INTO peer_stats (peer, what, n, last_at, detail) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (peer, what) DO UPDATE SET n = peer_stats.n + 1, last_at = excluded.last_at, detail = excluded.detail`,
      peer,
      what,
      Date.now(),
      detail?.slice(0, 200) ?? null,
    );
  }

  counters(): PeerCounter[] {
    return rows<PeerCounter>(
      this.sql,
      "SELECT peer, what, n, last_at, detail FROM peer_stats ORDER BY peer, what",
    );
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(exp) * 1000 + 1000 AS at FROM peer_jti",
    ).at;
  }

  override sweep(now: number): void {
    rows(this.sql, "DELETE FROM peer_jti WHERE exp * 1000 <= ?", now);
  }
}
