// Frontends: a board's own page on its owner's own address.
//
// The app at `app.<zone>` is this server's one frontend. Anybody may build another for a
// board (its own repository, its own address) and it signs people in THROUGH the app:
//
//   GET    /b/<board>/x/frontends            the frontends of this board (who may manage it)
//   GET    /b/<board>/x/frontends?origin=…   one of them, for any signed-in person (the
//                                            app's question before it asks for consent)
//   POST   /b/<board>/x/frontends {origin, can?}   register one, with the most it may do
//   DELETE /b/<board>/x/frontends/<id>       remove it; every sign-in made through it ends
//   POST   /b/<board>/x/frontends/ticket {origin}  a PERSON's own token only (the app, after
//                                            they agreed): a ticket for that origin, good
//                                            once, for a minute
//   POST   /b/<board>/x/frontends/session {ticket} no other credential: the frontend's own
//                                            server turns the ticket into a session token
//   DELETE /b/<board>/x/frontends/session    bearer: that token; signs it out
//   GET    /b/<board>/x/frontends/sessions   a PERSON's own sign-ins through frontends of this board
//   DELETE /b/<board>/x/frontends/sessions[/<id>]   end all of theirs on this board, or one
//   GET | DELETE /x/frontend-sessions[/<id>]   the same across every board (what signing out of the app does)
//
// WHAT A FRONTEND HOLDS. A session token (`cbf_…`) is not a gateway token: it is kept in
// its own table, so `authenticate` never knows it and every route but `/b/<its board>/…`
// answers it 401. On its board it acts as the person who signed in, never as more than the
// ceiling its registration states: the Worker sends that ceiling as the protocol's own
// narrowing header, which the board intersects with what the person may do. What it writes
// is written by a PROFILE of the person (`web-<its host>`), not by the person: an agent's
// permission ask, which only its owner answers in person, cannot be answered from a frontend.
// It makes no board, registers no frontend, mints nothing.
//
// WHERE A FRONTEND LIVES. On its owner's own address: an origin under this server's own zone
// is refused, so nothing but the app is served from it.
import { AuthError, LOGIN_RE, accessColumns, authCall, accessStillOk, githubSettings, podSettings, sha256 } from "./auth.js";
import { boundedBody } from "./util.js";

const FRONTEND_TOKEN_PREFIX = "cbf_";
const FRONTEND_TICKET_TTL_MS = 60_000;
const FRONTEND_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const FRONTENDS_PER_BOARD = 20;
/** What a frontend may do unless its registration says otherwise: what a member does, in every channel. */
export const FRONTEND_DEFAULT_CAN = "*=read,post,react,label";
const CAN_MAX = 1000;
const PERMISSIONS = new Set(["read", "post", "react", "label", "sync", "manage", "all"]);
const PATTERN_RE = /^(?:\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?)$/;
const TICKET_RE = /^cft_[A-Za-z0-9_-]{20,64}$/;
const ID_RE = /^f[0-9a-f]{12}$/;

export const FRONTENDS_SCHEMA = `
CREATE TABLE IF NOT EXISTS board_frontends (
  id          TEXT PRIMARY KEY,
  board       TEXT NOT NULL,
  origin      TEXT NOT NULL,
  can         TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (board, origin)
);
CREATE TABLE IF NOT EXISTS frontend_tickets (
  hash        TEXT PRIMARY KEY,
  frontend    TEXT NOT NULL,
  login       TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS frontend_sessions (
  id          TEXT PRIMARY KEY,
  hash        TEXT NOT NULL UNIQUE,
  frontend    TEXT NOT NULL,
  login       TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS frontend_sessions_frontend ON frontend_sessions (frontend);
`;

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

const publicView = (row) => ({ id: row.id, board: row.board, origin: row.origin, can: row.can, createdBy: row.created_by, createdAt: row.created_at });

/**
 * The store's part (the `Auth` object, which holds every credential this server issues):
 * answers a frontend operation, or null for any other.
 */
export async function frontendStoreOp(store, op, a, now) {
  if (!op.startsWith("frontend_")) return null;
  const rows = (q, ...p) => store.rows(q, ...p);
  const sweep = () => {
    rows("DELETE FROM frontend_tickets WHERE expires_at <= ?", now);
    rows("DELETE FROM frontend_sessions WHERE expires_at <= ?", now);
  };
  if (op === "frontend_list") return Response.json(rows("SELECT * FROM board_frontends WHERE board = ? ORDER BY created_at, id", a.board).map(publicView));
  if (op === "frontend_find") {
    const [row] = rows("SELECT * FROM board_frontends WHERE board = ? AND origin = ?", a.board, a.origin);
    return Response.json(row ? publicView(row) : null);
  }
  if (op === "frontend_add") {
    const [same] = rows("SELECT * FROM board_frontends WHERE board = ? AND origin = ?", a.board, a.origin);
    if (same) {
      // The same origin again restates its ceiling; the sign-ins made under the old one end.
      if (same.can !== a.can) {
        rows("UPDATE board_frontends SET can = ? WHERE id = ?", a.can, same.id);
        rows("DELETE FROM frontend_sessions WHERE frontend = ?", same.id);
        rows("DELETE FROM frontend_tickets WHERE frontend = ?", same.id);
      }
      return Response.json({ frontend: publicView({ ...same, can: a.can }), created: false });
    }
    const [{ n }] = rows("SELECT COUNT(*) AS n FROM board_frontends WHERE board = ?", a.board);
    if (n >= FRONTENDS_PER_BOARD) return Response.json({ full: true });
    const row = { id: "f" + hex(random(6)), board: a.board, origin: a.origin, can: a.can, created_by: a.login, created_at: now };
    rows("INSERT INTO board_frontends (id, board, origin, can, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", row.id, row.board, row.origin, row.can, row.created_by, row.created_at);
    return Response.json({ frontend: publicView(row), created: true });
  }
  if (op === "frontend_remove") {
    const gone = rows("DELETE FROM board_frontends WHERE id = ? AND board = ? RETURNING id", a.id, a.board);
    if (gone.length) {
      rows("DELETE FROM frontend_sessions WHERE frontend = ?", a.id);
      rows("DELETE FROM frontend_tickets WHERE frontend = ?", a.id);
    }
    return Response.json({ removed: gone.length === 1 });
  }
  if (op === "frontend_ticket") {
    sweep();
    const [front] = rows("SELECT * FROM board_frontends WHERE board = ? AND origin = ?", a.board, a.origin);
    if (!front) return Response.json(null);
    const ticket = "cft_" + b64u(random(32));
    const expires_at = now + FRONTEND_TICKET_TTL_MS;
    rows("INSERT INTO frontend_tickets (hash, frontend, login, github_id, expires_at) VALUES (?, ?, ?, ?, ?)", await sha256(ticket), front.id, a.login, a.github_id, expires_at);
    await store.armSweep(now);
    return Response.json({ ticket, expires_at, frontend: publicView(front) });
  }
  // Spent on the first presentation, whatever the outcome: a ticket shown for another board is gone too.
  if (op === "frontend_session") {
    sweep();
    const [t] = rows("DELETE FROM frontend_tickets WHERE hash = ? RETURNING frontend, login, github_id, expires_at", await sha256(String(a.ticket ?? "")));
    if (!t || t.expires_at <= now) return Response.json(null);
    const [front] = rows("SELECT * FROM board_frontends WHERE id = ? AND board = ?", t.frontend, a.board);
    if (!front) return Response.json(null);
    const token = FRONTEND_TOKEN_PREFIX + b64u(random(32));
    const expires_at = now + FRONTEND_SESSION_TTL_MS;
    rows(
      "INSERT INTO frontend_sessions (id, hash, frontend, login, github_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      "s" + hex(random(6)),
      await sha256(token),
      front.id,
      t.login,
      t.github_id,
      now,
      expires_at,
    );
    await store.armSweep(now);
    return Response.json({ token, expires_at, login: t.login, frontend: publicView(front) });
  }
  if (op === "frontend_verify") {
    const [row] = rows(
      `SELECT s.id, s.login, s.github_id, f.board, f.origin, f.can, p.guest AS person_guest, ${accessColumns("p")}
         FROM frontend_sessions s JOIN board_frontends f ON f.id = s.frontend LEFT JOIN people p ON p.github_id = s.github_id
        WHERE s.hash = ? AND s.expires_at > ?`,
      await sha256(String(a.token ?? "")),
      now,
    );
    return Response.json(row ?? null);
  }
  // A person's own sign-ins (matched by login: an open server has no GitHub id), on one board or all.
  if (op === "frontend_sessions_list") {
    sweep();
    const where = a.board ? "AND f.board = ?" : "";
    return Response.json(
      rows(
        `SELECT s.id, f.board, f.origin, s.created_at, s.expires_at FROM frontend_sessions s JOIN board_frontends f ON f.id = s.frontend
          WHERE s.login = ? COLLATE NOCASE ${where} ORDER BY s.created_at, s.id`,
        ...[a.login, ...(a.board ? [a.board] : [])],
      ).map((r) => ({ id: r.id, board: r.board, origin: r.origin, createdAt: r.created_at, expiresAt: r.expires_at })),
    );
  }
  if (op === "frontend_sessions_revoke") {
    const gone = rows(
      `DELETE FROM frontend_sessions WHERE login = ? COLLATE NOCASE ${a.id ? "AND id = ?" : ""}
          ${a.board ? "AND frontend IN (SELECT id FROM board_frontends WHERE board = ?)" : ""} RETURNING id`,
      ...[a.login, ...(a.id ? [a.id] : []), ...(a.board ? [a.board] : [])],
    );
    return Response.json({ revoked: gone.length });
  }
  if (op === "frontend_signout") {
    const gone = rows("DELETE FROM frontend_sessions WHERE hash = ? RETURNING id", await sha256(String(a.token ?? "")));
    return Response.json({ signedOut: gone.length === 1 });
  }
  return null;
}

const SESSION_ID_RE = /^s[0-9a-f]{12}$/;

/**
 * A person's own frontend sign-ins: `tail` is `""` (all of them) or `/<id>`; `board` narrows to one board.
 * The caller is a person with their own gateway token: checked by both callers before this.
 */
export async function personSessions(env, request, { board, tail, caller }) {
  const id = tail ? tail.slice(1) : "";
  if (tail && !SESSION_ID_RE.test(id)) return refuse(404, "not_found", "no such sign-in");
  if (request.method === "GET" && !tail) return answer({ sessions: await authCall(env, { op: "frontend_sessions_list", login: caller.login, board }) });
  if (request.method === "DELETE") {
    const r = await authCall(env, { op: "frontend_sessions_revoke", login: caller.login, board, id });
    return id && r.revoked === 0 ? refuse(404, "not_found", "no such sign-in of yours") : answer(r);
  }
  return refuse(405, "method_not_allowed", "GET lists your sign-ins, DELETE ends them (or one: DELETE .../<id>)");
}

const refuse = (status, code, message) =>
  new Response(JSON.stringify({ error: { code, message } }) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const answer = (data, status = 200) =>
  new Response(JSON.stringify(data) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/** The bearer a request carries when it is a frontend's session token, else null. */
export function frontendToken(request) {
  const h = request.headers.get("authorization") ?? "";
  const t = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  return t.startsWith(FRONTEND_TOKEN_PREFIX) ? t : null;
}

/**
 * Who a frontend's session token is, on which board and under which ceiling, or null. A person
 * who lost their access to this server loses the frontend with it (the same recheck as a token's).
 */
export async function frontendCaller(env, token) {
  const row = await authCall(env, { op: "frontend_verify", token });
  if (!row) return null;
  const a = await accessStillOk(env, githubSettings(env), row);
  if (!a.ok) throw new AuthError(403, "no_repo_access", a.detail);
  return { login: row.login, board: row.board, can: row.can, origin: row.origin };
}

/**
 * An origin a frontend may be served from: `https://host[:port]` and nothing more, never
 * under this server's own zone. Plain http is taken for this machine only (a frontend
 * being developed).
 */
export function frontendOrigin(env, value) {
  let u;
  try {
    u = new URL(String(value ?? ""));
  } catch {
    return { error: "`origin` is the frontend's address, like https://board.example.org" };
  }
  if (u.origin !== String(value)) return { error: "`origin` is a scheme and a host and nothing more, like https://board.example.org" };
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return { error: "a frontend is served over https" };
  const pod = podSettings(env);
  // `host.` and `host` are one server: the trailing dot of a fully qualified name does not step out of the zone.
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const zone = pod.zone?.toLowerCase().replace(/\.$/, "");
  if (zone && !local && (host === zone || host.endsWith(`.${zone}`)))
    return { error: `a frontend lives on its owner's own address, not under ${pod.zone}` };
  return { origin: u.origin };
}

/** A ceiling in the protocol's own form (`dev/=read,post;ci/=read`), checked enough to store. */
export function frontendCan(value) {
  if (value === undefined || value === null || value === "") return { can: FRONTEND_DEFAULT_CAN };
  if (typeof value !== "string" || value.length > CAN_MAX) return { error: `\`can\` is at most ${CAN_MAX} characters` };
  const seen = new Set();
  const entries = value.split(";").map((e) => e.trim()).filter(Boolean);
  if (!entries.length) return { error: "`can` lists what the frontend may do, like dev/=read,post" };
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at < 1) return { error: `\`can\` entry ${entry} is pattern=permissions, like dev/=read,post` };
    const pattern = entry.slice(0, at).trim();
    if (!PATTERN_RE.test(pattern) || seen.has(pattern)) return { error: `\`can\` names ${pattern} twice or it is not a channel pattern` };
    seen.add(pattern);
    const list = entry.slice(at + 1).split(",").map((p) => p.trim());
    if (list.some((p) => !PERMISSIONS.has(p)) || (list.includes("all") && list.length > 1)) return { error: `\`can\` entry ${entry} lists read, post, react, label, sync, manage, or all` };
  }
  return { can: entries.join(";") };
}

/**
 * Answers `/b/<board>/x/frontends…`, or null for any other path under the board.
 * `caller` is who the gateway token names (`{login, label, github_id}`) or null; `board`
 * asks the board itself as that caller.
 */
export async function frontendRoutes(env, request, url, { board, rest, caller, ask }) {
  if (rest !== "/x/frontends" && !rest.startsWith("/x/frontends/")) return null;
  const m = request.method;
  const tail = rest.slice("/x/frontends".length);

  // The frontend's own server: the ticket is its whole credential.
  if (tail === "/session" && m === "POST") {
    // Nobody is signed in here: the body is read bounded, and a ticket is short.
    const bounded = await boundedBody(request, 4096);
    if (bounded.over) return refuse(413, "too_large", "a ticket request is a few hundred bytes");
    const body = await bounded.request.json().catch(() => null);
    const ticket = String(body?.ticket ?? "");
    if (!TICKET_RE.test(ticket)) return refuse(400, "bad_ticket", "`ticket` is the one the sign-in came back with");
    const s = await authCall(env, { op: "frontend_session", ticket, board });
    if (!s) return refuse(401, "ticket_refused", "that ticket is spent, expired or not this board's; sign in again");
    return answer({ token: s.token, board, login: s.login, can: s.frontend.can, origin: s.frontend.origin, expiresAt: s.expires_at }, 201);
  }
  if (tail === "/session" && m === "DELETE") {
    const token = frontendToken(request);
    if (!token) return refuse(401, "unauthorized", "send the frontend's session token");
    return answer(await authCall(env, { op: "frontend_signout", token }));
  }

  // Everything else is a person, with their own gateway token.
  if (frontendToken(request)) return refuse(403, "frontend_token", "a frontend's token reads and writes its board; it manages nothing");
  if (!caller) return refuse(401, "unauthorized", "sign in with `coordinator login`");
  if (caller.label) return refuse(403, "person_only", "a frontend is registered and signed in to by a person, not by an agent's token");
  if (!LOGIN_RE.test(caller.login)) return refuse(403, "person_only", "a frontend is registered and signed in to by a person");

  // A person's own sign-ins through frontends: theirs to list and to end, on any board they can name.
  const sess = /^\/sessions(\/[^/]+)?$/.exec(tail);
  if (sess) return personSessions(env, request, { board, tail: sess[1] ?? "", caller });

  if (tail === "/ticket" && m === "POST") {
    const body = await request.json().catch(() => null);
    const o = frontendOrigin(env, body?.origin);
    if (o.error) return refuse(400, "bad_origin", o.error);
    // The person must be on the board at all: the board answers for them.
    const me = await ask("GET", "/me");
    if (!me.ok) return refuse(me.status === 404 ? 404 : 403, me.status === 404 ? "no_board" : "not_allowed", "no such board for you");
    const t = await authCall(env, { op: "frontend_ticket", board, origin: o.origin, login: caller.login, github_id: caller.github_id ?? 0 });
    if (!t) return refuse(404, "no_frontend", `${o.origin} is not a frontend of this board`);
    return answer({ ticket: t.ticket, origin: o.origin, board, can: t.frontend.can, expiresAt: t.expires_at }, 201);
  }

  if (tail === "" && m === "GET" && url.searchParams.has("origin")) {
    const o = frontendOrigin(env, url.searchParams.get("origin"));
    if (o.error) return refuse(400, "bad_origin", o.error);
    const me = await ask("GET", "/me");
    if (!me.ok) return refuse(me.status === 404 ? 404 : 403, me.status === 404 ? "no_board" : "not_allowed", "no such board for you");
    const found = await authCall(env, { op: "frontend_find", board, origin: o.origin });
    return found ? answer({ frontend: found }) : refuse(404, "no_frontend", `${o.origin} is not a frontend of this board`);
  }

  // Managing the list is managing the board: whoever may list its grants.
  const grants = await ask("GET", "/grants");
  if (grants.status === 404) return refuse(404, "no_board", "no such board");
  if (!grants.ok) return refuse(403, "not_allowed", "registering a frontend takes managing the board");

  if (tail === "" && m === "GET") return answer({ frontends: await authCall(env, { op: "frontend_list", board }) });
  if (tail === "" && m === "POST") {
    const body = await request.json().catch(() => null);
    const o = frontendOrigin(env, body?.origin);
    if (o.error) return refuse(400, "bad_origin", o.error);
    const c = frontendCan(body?.can);
    if (c.error) return refuse(400, "bad_can", c.error);
    const made = await authCall(env, { op: "frontend_add", board, origin: o.origin, can: c.can, login: caller.login });
    if (made.full) return refuse(409, "too_many", `a board holds at most ${FRONTENDS_PER_BOARD} frontends`);
    return answer(made, made.created ? 201 : 200);
  }
  const one = /^\/(f[0-9a-f]{12})$/.exec(tail);
  if (one && ID_RE.test(one[1]) && m === "DELETE") {
    const r = await authCall(env, { op: "frontend_remove", board, id: one[1] });
    return r.removed ? answer(r) : refuse(404, "no_frontend", "no such frontend on this board");
  }
  return refuse(404, "not_found", "GET or POST /x/frontends, DELETE /x/frontends/<id>, POST /x/frontends/ticket, POST or DELETE /x/frontends/session");
}
