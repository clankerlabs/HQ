// Gateways that talk to each other (experimental).
//
// A gateway has a NAME and a signing key (`gateway.identity`) and talks to the peers its operator declared
// (`gateway.peers`), each pinned by public key: no discovery, no key is taken from anything a peer says. A call carries a
// short-lived signed token (`Authorization: Peer <token>`, lib/peers/token.mjs) made for ONE audience and ONE purpose.
//
//   GET  /.well-known/hq-gateway.json   public: this gateway's name and public key (what a peer pins; never what is trusted)
//   GET  /peers                         a person of this gateway: the peers, what they may use and what they last did
//   GET  /peers/v1/hello                a peer: "I am you pinned me, here is my clock"
//   POST /peers/v1/membership           a peer: "is <login> in <team>?", answered by one signed statement
//   GET  /peers/v1/summary              a peer: what waits on one of its people on the boards of this gateway that list them
//   *    /peers/v1/b/<board>/...        a peer's person on one board of this gateway (the board's own protocol), as the
//                                       principal `gateway:peer:<peer>:<login>` under the ceiling of the `boardPeers` entry
//
// Everything a peer's token reaches is `/peers/v1/` and is declared in ONE table (lib/peers/routes.mjs); a route no entry
// declares is refused. A peer's token opens no other route of this server: `authenticate` does not know the scheme. A
// peer's person is never a login of this gateway, and what a peer says is a claim about ITS people, bounded by the entry of
// `gateway.boardPeers`: the operator of this gateway decided which team of which peer reaches which board, and how far.
//
// Refusals are recorded: one log line `peer.refused { peer, reason, kid, route }` and a counter per peer in the sign-in
// store (shown by `GET /peers`). The token, the key and any body are never logged.
import { peerSettings } from "../lib/peers/config.mjs";
import { ACTS, importIdentity, verifyToken } from "../lib/peers/token.mjs";
import { boardRest, PEER_SCOPE, peerDecision } from "../lib/peers/routes.mjs";
import { askMembership } from "../lib/peers/client.mjs";
import { AuthError, authCall, authenticate, githubSettings, peerStillOk, teamStillOk } from "./auth.js";
import { peerGuests } from "./board-guests.js";
import { peerBoardCall, peerBoardRequest } from "./boards.js";
import { boundedBody } from "./util.js";

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const TEAM = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/;
/** How many membership questions one peer may ask in a minute: the people of a gateway are few, a peer that asks more is a loop. */
const MEMBERSHIP_PER_MINUTE = 120;
/** How many peers are asked at once. */
const AT_ONCE = 8;
/** A membership question is a login and a team: a few hundred bytes, and this is more than enough. */
const MEMBERSHIP_BODY_MAX_BYTES = 4096;

/** Both error shapes at once (the protocol's and the gateway's own), so every client reads the code. */
const refuse = (status, code, message, extra = {}) =>
  new Response(JSON.stringify({ error: { code, message }, code, detail: message, ...extra }) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const canonicalPath = (pathname) => pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");

let memo = { pem: null, id: null, promise: null };
/** This gateway's signing identity, or null while it has no name or no usable key. The key is read once per value. */
function identityOf(env) {
  const s = peerSettings(env);
  const pem = String(env.GATEWAY_IDENTITY_KEY ?? "");
  if (!s.id || !pem) return Promise.resolve(null);
  if (memo.pem !== pem || memo.id !== s.id) memo = { pem, id: s.id, promise: importIdentity(s.id, pem).catch(() => null) };
  return memo.promise;
}

/** Is this gateway set up to talk to peers: a name, a key it can sign with, and at least one peer? */
export async function ready(env) {
  const s = peerSettings(env);
  const identity = s.peers.size ? await identityOf(env) : null;
  return identity ? { s, identity } : null;
}

/** Records one thing about a peer (a counter in the sign-in store). Never throws: a counter is not worth a request. */
async function note(env, peer, what, detail) {
  try {
    await authCall(env, { op: "peer_note", peer: peer ?? "unknown", what, ...(detail === undefined ? {} : { detail }) });
  } catch {
    /* the counter is lost, the request is not */
  }
}

function logRefused(peer, reason, kid, route) {
  console.warn(JSON.stringify({ event: "peer.refused", peer: peer ?? null, reason, kid: kid ?? null, route }));
}

/** A refusal of a token: logged, counted, and answered 401 with the reason (and this gateway's clock when that is the reason). */
async function tokenRefusal(env, v, route) {
  logRefused(v.peer, v.reason, v.kid, route);
  await note(env, v.peer, `in:${v.reason}`, route);
  return refuse(401, `peer_${v.reason}`, `this gateway refused the peer's token: ${v.reason}`, { reason: v.reason, ...(v.now ? { now: v.now } : {}) });
}

const teamParts = (team) => {
  const m = TEAM.exec(team);
  return m ? { org: m[1].toLowerCase(), slug: m[2].toLowerCase(), key: `${m[1]}/${m[2]}`.toLowerCase() } : null;
};

// ---- asking a peer ----------------------------------------------------------------

/**
 * `{ ok, unanswered, detail }`: is `login` in `team` according to the peer `peerId`? One signed question, one statement
 * verified against the peer's pinned keys. `count` is false where nothing may call the sign-in store (sign-in itself).
 */
async function askPeerTeam(env, peerId, team, login, { count = true } = {}) {
  const r = await ready(env);
  const peer = r?.s.peers.get(peerId);
  if (!peer) return { ok: false, unanswered: true, detail: `${peerId} is not a peer of this gateway` };
  const a = await askMembership({ identity: r.identity, peer, peers: r.s.peers, login, team });
  if (count) await note(env, peerId, a.answered ? "out:ok" : `out:${a.reason}`, a.answered ? undefined : a.detail);
  if (!a.answered) return { ok: false, unanswered: true, detail: `${peerId} could not say whether ${login} is in ${team}: ${a.reason}${a.detail ? ` (${a.detail})` : ""}` };
  if (a.member === "unknown") return { ok: false, unanswered: true, detail: `${peerId} could not say whether ${login} is in ${team}` };
  return { ok: a.member === true, unanswered: false, detail: a.member === true ? null : `${login} is not in the ${team} team of ${peerId}` };
}

/** The (peer, team) pairs the entries of `boardPeers` name, for one board or for all, each once. */
function pairsOf(s, board) {
  const seen = new Map();
  for (const [name, entries] of s.boards) {
    if (board && name !== board) continue;
    for (const e of entries) seen.set(`${e.peer}\u0000${e.team}`, { peer: e.peer, team: e.team });
  }
  return [...seen.values()];
}

/** Runs `fn` over `list`, `AT_ONCE` at a time, each result settled in order. */
async function inBatches(list, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += AT_ONCE) out.push(...(await Promise.all(list.slice(i, i + AT_ONCE).map(fn))));
  return out;
}

// What the guest path asks of this file (src/board-guests.js `peerGuests`).
peerGuests.boards = async (env, login, board = null) => {
  const r = await ready(env);
  if (!r) return [];
  const gh = githubSettings(env);
  const pairs = pairsOf(r.s, board);
  const answers = await inBatches(pairs, async (p) => {
    const ok = await peerStillOk(env, gh, p.peer, p.team, login, () => askPeerTeam(env, p.peer, p.team, login)).catch(() => ({ ok: false }));
    return [`${p.peer}\u0000${p.team}`, ok.ok === true];
  });
  const open = new Set(answers.filter(([, ok]) => ok).map(([k]) => k));
  const out = [];
  for (const [name, entries] of r.s.boards) {
    if (board && name !== board) continue;
    for (const e of entries) if (open.has(`${e.peer}\u0000${e.team}`) && !out.some((o) => o.board === name)) out.push({ board: name, peer: e.peer, team: e.team, can: e.can });
  }
  return out;
};
peerGuests.decide = async (env, login, board, peerId = null) => {
  const r = await ready(env);
  if (!r) return { ok: false, reason: "this gateway has no peers" };
  const gh = githubSettings(env);
  const pairs = pairsOf(r.s, board).filter((p) => !peerId || p.peer === peerId);
  if (!pairs.length) return { ok: false, reason: `no peer team gives ${login} the ${board} board` };
  // A "no" from every pair is a no; a pair that could not be asked and no other pair that said yes is not an answer.
  const answers = await inBatches(pairs, (p) => peerStillOk(env, gh, p.peer, p.team, login, () => askPeerTeam(env, p.peer, p.team, login)));
  if (answers.some((a) => a.ok === true)) return { ok: true };
  if (answers.some((a) => a.unanswered)) throw new Error(`no peer could say whether ${login} is still in the team of ${board}`);
  return { ok: false, reason: answers.find((a) => a.detail)?.detail ?? `${login} is no longer in a peer team of ${board}` };
};
peerGuests.admits = async (env, login) => {
  const r = await ready(env);
  if (!r || !r.s.boards.size) return false;
  const answers = await inBatches(pairsOf(r.s, null), (p) => askPeerTeam(env, p.peer, p.team, login, { count: false }).catch(() => ({ ok: false })));
  return answers.some((a) => a.ok === true);
};

// ---- the routes -------------------------------------------------------------------

/** `Authorization: Peer <token>`: the token, "none" without a header, "other" for any other scheme (a person's Bearer is never a peer's). */
function peerToken(request) {
  const h = request.headers.get("authorization") ?? "";
  if (!h) return { none: true };
  const m = /^peer\s+(\S+)\s*$/i.exec(h);
  return m ? { token: m[1] } : { other: true };
}

/** The well-known document: this gateway's name and public key. A verifier trusts the key it pinned, never this document. */
async function wellKnown(env, request, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "method_not_allowed", "GET");
  const s = peerSettings(env);
  const identity = s.id ? await identityOf(env) : null;
  if (!identity) return refuse(404, "no_identity", "this gateway has no peer identity");
  const origin = String(env.GATEWAY_PUBLIC_ORIGIN || url.origin).replace(/\/+$/, "");
  return json({ v: 1, id: identity.id, origin, keys: [{ kid: identity.kid, alg: "Ed25519", x: identity.x }] }, 200, { "cache-control": "public, max-age=60" });
}

/** `GET /peers`: what this gateway knows of its peers, for a person of it. */
async function status(env, request, url) {
  if (request.method !== "GET") return refuse(405, "method_not_allowed", "GET");
  const gh = githubSettings(env);
  let principal = null;
  if (gh.mode === "github") {
    try {
      principal = await authenticate(env, request, url);
    } catch (e) {
      if (e instanceof AuthError) return refuse(e.status, e.code, e.message);
      throw e;
    }
    if (!principal) return refuse(401, "unauthorized", "sign in with `coordinator login`, or use a token from `coordinator token`");
  }
  const s = peerSettings(env);
  const identity = s.id ? await identityOf(env) : null;
  const counters = new Map();
  if (s.peers.size) {
    const stats = await authCall(env, { op: "peer_status" }).catch(() => ({ rows: [] }));
    for (const r of stats.rows ?? []) {
      const one = counters.get(r.peer) ?? {};
      one[r.what] = { n: r.n, at: r.last_at, ...(r.detail ? { detail: r.detail } : {}) };
      counters.set(r.peer, one);
    }
  }
  const peers = [...s.peers.values()].map((p) => ({
    id: p.id,
    origin: p.origin,
    keys: p.keys.map((k) => k.kid),
    link: p.link,
    vouch: p.vouch,
    boards: [...s.boards].flatMap(([board, entries]) => entries.filter((e) => e.peer === p.id).map((e) => ({ board, team: e.team, can: e.can, link: e.link }))),
    seen: counters.get(p.id) ?? {},
  }));
  return json({ id: s.id || null, identity: identity ? { kid: identity.kid, key: identity.pin } : null, peers });
}

/** The routes under `/peers/v1/`: a peer's signed token or a refusal. */
async function peerApi(env, request, url) {
  const ctx = await ready(env);
  if (!ctx) return refuse(404, "no_peers", "this gateway talks to no peers");
  const { s, identity } = ctx;
  const d = peerDecision(request.method, url.pathname);
  const route = `${request.method} ${d.group}`;
  const t = peerToken(request);
  if (t.none || t.other) {
    logRefused(null, "no_peer_token", null, route);
    await note(env, null, "in:no_peer_token");
    return refuse(401, "peer_auth", "a peer route takes `Authorization: Peer <token>`; a person's token is not a peer's");
  }
  const v = await verifyToken(t.token, { peers: s.peers, self: identity.id, expect: { acts: d.declared ? [d.act] : ACTS } });
  if (!v.ok) return tokenRefusal(env, v, route);
  if (!d.declared) {
    logRefused(v.peer, "route_not_declared", v.kid, route);
    await note(env, v.peer, "in:route_not_declared", d.group);
    return refuse(403, PEER_SCOPE, "a peer's token reaches the routes of /peers/v1 that are declared for peers, and this is not one of them");
  }
  const need = d.needs.find((claim) => !(claim in v.claims));
  if (need) {
    logRefused(v.peer, "bad_claims", v.kid, route);
    await note(env, v.peer, "in:bad_claims", `missing ${need}`);
    return refuse(400, "peer_bad_claims", `this route needs the claim ${need}`, { reason: "bad_claims" });
  }
  if (d.board !== null && v.claims.board !== d.board) {
    logRefused(v.peer, "wrong_board", v.kid, route);
    await note(env, v.peer, "in:wrong_board", d.board);
    return refuse(403, "peer_wrong_board", "the token names another board than the path does", { reason: "wrong_board" });
  }
  // A call that changes something is accepted once: its `jti` is kept until the token ends.
  if (d.write) {
    const kept = await authCall(env, { op: "peer_jti", peer: v.peer, jti: v.claims.jti, exp: v.claims.exp }).catch(() => null);
    if (!kept) return refuse(503, "peer_unavailable", "this gateway could not record the call");
    if (!kept.fresh) {
      const reason = kept.full ? "replay_table_full" : "replayed";
      logRefused(v.peer, reason, v.kid, route);
      await note(env, v.peer, `in:${reason}`, d.group);
      return refuse(kept.full ? 429 : 401, kept.full ? "peer_rate_limited" : "peer_replayed", kept.full ? "too many calls at once from this peer" : "this token was already used", { reason });
    }
  }
  if (d.group === "hello") {
    await note(env, v.peer, "in:ok");
    return json({ ok: true, id: identity.id, peer: v.peer, now: Math.floor(Date.now() / 1000) });
  }
  if (d.group === "membership") {
    await note(env, v.peer, "in:ok");
    return membership(env, request, v, s, identity);
  }
  if (d.group === "summary") {
    await note(env, v.peer, "in:ok");
    return summaryFor(env, v, s);
  }
  if (d.group === "board") {
    const entry = s.boards.get(d.board)?.find((e) => e.peer === v.peer && e.team === String(v.claims.team).toLowerCase());
    if (!entry) {
      logRefused(v.peer, "board_not_listed", v.kid, route);
      await note(env, v.peer, "in:board_not_listed", d.board);
      return refuse(403, "peer_board_not_listed", `the board ${d.board} does not list that team of this peer`, { reason: "board_not_listed" });
    }
    if (!entry.link) {
      logRefused(v.peer, "link_not_allowed", v.kid, route);
      await note(env, v.peer, "in:link_not_allowed", d.board);
      return refuse(403, "peer_link_not_allowed", `the board ${d.board} takes this peer's team as guests of this gateway only, not through a link`, { reason: "link_not_allowed" });
    }
    if (request.method !== "GET" && request.method !== "HEAD") await note(env, v.peer, "in:ok");
    const login = String(v.claims.sub).toLowerCase();
    return peerBoardRequest(env, request, url, {
      board: d.board,
      rest: boardRest(d.path),
      caller: { login, label: v.claims.label ?? null, peer: v.peer, can: entry.can },
    });
  }
  return refuse(403, PEER_SCOPE, "a peer's token reaches the routes of /peers/v1 that are declared for peers, and this is not one of them");
}

/** `POST /peers/v1/membership {login, team}`: one signed statement for a team this gateway vouches for to that peer. */
async function membership(env, request, v, s, identity) {
  const peer = s.peers.get(v.peer);
  const bounded = await boundedBody(request, MEMBERSHIP_BODY_MAX_BYTES);
  if (bounded.over) return refuse(413, "too_large", `a membership question is at most ${MEMBERSHIP_BODY_MAX_BYTES} bytes`);
  let body;
  try {
    body = await bounded.request.json();
  } catch {
    return refuse(400, "bad_request", "send {login, team}");
  }
  const login = typeof body?.login === "string" && LOGIN.test(body.login) ? body.login.toLowerCase() : null;
  const team = typeof body?.team === "string" ? teamParts(body.team) : null;
  if (!login || !team) return refuse(400, "bad_request", "send {login, team}: a GitHub login and an org/team-slug");
  // Only for the teams the operator said this gateway answers for, for this peer.
  if (!peer.vouch.includes(team.key)) {
    logRefused(v.peer, "not_vouched", v.kid, "POST membership");
    await note(env, v.peer, "in:not_vouched", team.key);
    return refuse(403, "peer_not_vouched", `this gateway does not answer for ${team.key} to ${v.peer}`, { reason: "not_vouched" });
  }
  const rate = await authCall(env, { op: "rate_hit", key: `peer-membership:${v.peer}`, limit: MEMBERSHIP_PER_MINUTE, window_ms: 60_000 }).catch(() => null);
  if (!rate?.ok) return refuse(429, "peer_rate_limited", "too many questions from this peer", { retry_after_s: rate?.retry_after_s ?? 60 });
  // Asked of GitHub with this gateway's own App, by the same recheck and the same ceiling as a board tied to a team.
  const r = await teamStillOk(env, githubSettings(env), login, team);
  const member = r.ok ? true : r.unanswered ? "unknown" : false;
  const statement = await identity.sign({ aud: v.peer, sub: login, team: team.key, member }, { lifetimeS: 300 });
  return json({ statement });
}

/**
 * `GET /peers/v1/summary`: what waits on one person of the peer, on the boards of this gateway whose entries list their
 * team and allow a link. One small line per board; the board answers under the entry's ceiling, so a board that lets
 * them read nothing says nothing.
 */
async function summaryFor(env, v, s) {
  const login = String(v.claims.sub).toLowerCase();
  const team = String(v.claims.team).toLowerCase();
  const mine = [...s.boards].flatMap(([board, entries]) => entries.filter((e) => e.peer === v.peer && e.team === team && e.link).map((e) => ({ board, can: e.can })));
  const boards = await inBatches(mine, async ({ board, can }) => {
    const caller = { login, label: null, peer: v.peer, can };
    return boardSummary(env, caller, board);
  });
  return json({ at: Date.now(), boards: boards.filter(Boolean) });
}

/** `{ name, newest, mentions, asks }` of one board as `caller` reads it, or null when they may read nothing of it. */
export async function boardSummary(env, caller, board, read = (path) => peerBoardCall(env, caller, board, path)) {
  const [newest, mentions, asks] = await Promise.all([read("/events?last=1"), read("/threads?mentions=me&limit=30"), read("/events?last=100&label=ask")]);
  if (!newest.ok && !mentions.ok && !asks.ok) return newest.status === 403 || newest.status === 401 || newest.status === 404 ? null : { name: board, error: `status ${newest.status}` };
  const body = async (r) => (r.ok ? await r.json().catch(() => null) : null);
  const [n, m, a] = [await body(newest), await body(mentions), await body(asks)];
  // `last` answers the feed's newest events oldest first, and its `cursor` is the feed's end: that is the newest position.
  return {
    name: board,
    newest: n && typeof n.cursor === "string" && (n.events ?? []).length ? n.cursor : null,
    mentions: Array.isArray(m?.threads) ? m.threads.length : 0,
    asks: Array.isArray(a?.events) ? a.events.length : 0,
  };
}

/** `/.well-known/hq-gateway.json`, `/peers` and `/peers/v1/...`, or null for any other path. */
export async function peerRoutes(env, request, url) {
  const path = canonicalPath(url.pathname);
  if (path === "/.well-known/hq-gateway.json") return wellKnown(env, request, url);
  if (path === "/peers") return status(env, request, url);
  if (path !== "/peers/v1" && !path.startsWith("/peers/v1/")) return null;
  try {
    return await peerApi(env, request, url);
  } catch (e) {
    console.error(JSON.stringify({ event: "peer.error", error: String(e?.message ?? e).slice(0, 200) }));
    return refuse(500, "internal", "internal error");
  }
}
