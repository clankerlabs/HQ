// What the Auth object keeps for peers (src/auth.js runs it: the one store of sign-ins and replays).
//
//   peer_jti     the `jti` of a token that changed something, until its `exp`: a replayed write is refused. A read is
//                harmless and is not tracked. Swept by the alarm.
//   peer_stats   one counter per (peer, what): `in:ok`, `in:<reason of a refusal>`, `out:ok`, `out:<reason>`, with the
//                time of the last and a short detail. What `GET /peers` shows and what an operator looks at when a peer
//                stops working. No token, no key and no body is ever written here.
//   peer_access  one row per (peer, team, login): the peer's last answer to "is this person in this team", moved by
//                the admission machine exactly as a person's row under a team is (src/admission.machine.js).
//
// `store` is the Auth object: `rows(sql, ...params)` and `writeAccess(...)`.

export const PEERS_SCHEMA = `
-- Peers: the tokens that changed something (replay window), the counters and the peers' answers about teams.
CREATE TABLE IF NOT EXISTS peer_jti (
  peer  TEXT NOT NULL,
  jti   TEXT NOT NULL,
  exp   INTEGER NOT NULL,
  PRIMARY KEY (peer, jti)
);
CREATE INDEX IF NOT EXISTS peer_jti_exp ON peer_jti (exp);
CREATE TABLE IF NOT EXISTS peer_stats (
  peer    TEXT NOT NULL,
  what    TEXT NOT NULL,
  n       INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  detail  TEXT,
  PRIMARY KEY (peer, what)
);
CREATE TABLE IF NOT EXISTS peer_access (
  peer              TEXT NOT NULL,
  team              TEXT NOT NULL,
  login             TEXT NOT NULL,
  access_ok         INTEGER NOT NULL DEFAULT 1,
  access_detail     TEXT,
  access_checked_at INTEGER,
  access_unknown_since INTEGER,
  access_retry_after   INTEGER,
  access_unknown_n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (peer, team, login)
);
`;

/** The most replay rows one peer may hold at once: a peer that writes faster than this is refused, not remembered. */
const JTI_MAX_PER_PEER = 20_000;
/** The most `what` counters one peer holds (the reasons are a short fixed list; this is a bound, not a design). */
const STATS_MAX_PER_PEER = 64;

/** When the next replay row stops mattering (the alarm's time), or null. */
export const peerNextSweep = (store) => store.rows("SELECT MIN(exp) * 1000 + 1000 AS at FROM peer_jti")[0]?.at ?? null;
/** Forgets the replay rows whose token has expired. */
export const peerSweep = (store, now) => store.rows("DELETE FROM peer_jti WHERE exp * 1000 <= ?", now);

/** The ops of the peers' tables, or null for an op that is not one of them. */
export async function peerStoreOp(store, op, a, now) {
  if (typeof op !== "string" || !op.startsWith("peer_")) return null;
  const text = (v, max) => String(v ?? "").slice(0, max);
  if (op === "peer_jti") {
    const peer = text(a.peer, 64);
    const jti = text(a.jti, 64);
    const exp = Number(a.exp);
    if (!peer || !jti || !Number.isSafeInteger(exp)) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    store.rows("DELETE FROM peer_jti WHERE exp * 1000 <= ?", now);
    const [{ n }] = store.rows("SELECT COUNT(*) AS n FROM peer_jti WHERE peer = ?", peer);
    if (n >= JTI_MAX_PER_PEER) return Response.json({ fresh: false, full: true });
    const taken = store.rows("INSERT INTO peer_jti (peer, jti, exp) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING jti", peer, jti, exp);
    return Response.json({ fresh: taken.length === 1 });
  }
  if (op === "peer_note") {
    const peer = text(a.peer, 64);
    const what = text(a.what, 64);
    if (!peer || !what) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
    const [{ n }] = store.rows("SELECT COUNT(*) AS n FROM peer_stats WHERE peer = ?", peer);
    const known = store.rows("SELECT 1 AS k FROM peer_stats WHERE peer = ? AND what = ?", peer, what).length > 0;
    if (!known && n >= STATS_MAX_PER_PEER) return Response.json({ ok: false, full: true });
    store.rows(
      `INSERT INTO peer_stats (peer, what, n, last_at, detail) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (peer, what) DO UPDATE SET n = peer_stats.n + 1, last_at = excluded.last_at, detail = excluded.detail`,
      peer,
      what,
      now,
      a.detail === undefined || a.detail === null ? null : text(a.detail, 200),
    );
    return Response.json({ ok: true });
  }
  if (op === "peer_status") return Response.json({ rows: store.rows("SELECT peer, what, n, last_at, detail FROM peer_stats ORDER BY peer, what") });
  if (op === "peer_get") {
    const [row] = store.rows(
      "SELECT peer, team, login, access_detail, access_ok, access_checked_at, access_unknown_since, access_retry_after, access_unknown_n FROM peer_access WHERE peer = ? AND team = ? AND login = ?",
      a.peer,
      a.team,
      a.login,
    );
    return Response.json(row ?? null);
  }
  if (op === "peer_put") {
    store.rows(
      `INSERT OR REPLACE INTO peer_access (peer, team, login, access_ok, access_detail, access_checked_at, access_unknown_since, access_retry_after, access_unknown_n)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0)`,
      a.peer,
      a.team,
      a.login,
      a.ok ? 1 : 0,
      a.detail ?? null,
      now,
    );
    return Response.json({ ok: true });
  }
  if (op === "peer_access") {
    return Response.json(store.writeAccess({ table: "peer_access", where: "peer = ? AND team = ? AND login = ?", keys: [a.peer, a.team, a.login], cols: "peer, team, login, access_detail" }, a, now));
  }
  return new Response("unknown op", { status: 400 });
}
