// The directory of gateways (experimental).
//
//   GET /auth/gateways         the gateways a person of this one can see: this one first, then its peers (name, origin)
//   GET /auth/summary          the person's own boards in one answer: what waits on them on each (computed here, held 5 s)
//   GET /auth/summary/peers    the same for each peer, asked in ONE round with a limit of 3 s each
//
// Nothing here is a store: the list is the peer list (`gateway.peers`), a summary is computed from the boards the person
// already reads, and the last good answer of a peer is kept in this isolate's memory only, to say "not answering, here is
// what it last said" instead of a gap. A peer that does not answer is a ROW that says why, never a failure of the list.
//
// A peer is asked as THIS gateway's person: one signed call (`act: call`, `sub`, `team`) per team this gateway vouches for to
// that peer and the person is in, read now through this gateway's own App. The token is made for that one peer and sent to its
// configured origin only (lib/peers/client.mjs); a peer answers for the boards that list that team and allow a link, as the
// principal of that team's person under the entry's ceiling, so a board that lets them read nothing says nothing.
import { callPeer } from "../lib/peers/client.mjs";
import { AuthError, authCall, githubSettings, teamStillOk } from "./auth.js";
import { boardCall, boardRoutes, boardsAvailable, callerOf } from "./boards.js";
import { boardSummary, ready } from "./peers.js";
import { peerSettings } from "../lib/peers/config.mjs";

/** How long a person's own summary is held: a screen that asks twice in a moment is answered once. */
const OWN_TTL_MS = 5000;
/** How long the last good answer of a peer may still be shown, marked as old. */
const STALE_MAX_MS = 24 * 60 * 60 * 1000;
/** How many boards and how many (peer, team) calls one request makes at most. */
const MAX_BOARDS = 100;
const MAX_CALLS = 64;
/** How many boards are read at once. */
const AT_ONCE = 8;
/** How many summaries one person may ask for in a minute: each one asks every peer. */
const PER_MINUTE = 30;
/** How many remembered answers there are at most (a person and a peer each). */
const MEMORY_MAX = 500;

const json = (data, status = 200) => new Response(JSON.stringify(data) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const refuse = (status, code, message) => json({ error: { code, message }, code, detail: message }, status);

/** What this isolate remembers: `own` (a person's summary, 5 s) and `last` (a peer's last good answer for a person). */
const own = new Map();
const last = new Map();
function remember(map, key, value) {
  if (map.size >= MEMORY_MAX && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}
async function inBatches(list, size, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(...(await Promise.all(list.slice(i, i + size).map(fn))));
  return out;
}

/** The person who asks: `{ caller }`, or `{ refusal }`. A frontend's session, a guest and an agent's token are not the person's own. */
async function personOf(request, env, url, { person = false } = {}) {
  let caller;
  try {
    caller = await callerOf(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return { refusal: refuse(e.status, e.code, e.message) };
    throw e;
  }
  if (!caller) return { refusal: refuse(401, "unauthorized", "sign in with `coordinator login`, or use a token from `coordinator token`") };
  if (caller.frontend || caller.guest) return { refusal: refuse(403, "guest_scope", "a guest's token and a frontend's session do not reach the directory") };
  if (person && caller.label) return { refusal: refuse(403, "person_only", "this is a person's call, not an agent's token's") };
  return { caller };
}

/** A person's calls in the last minute are counted, so one cannot make this gateway ask its peers without end. */
async function limited(env, login) {
  const hit = await authCall(env, { op: "rate_hit", key: `summary:${login.toLowerCase()}`, limit: PER_MINUTE, window_ms: 60_000 }).catch(() => null);
  return hit && hit.ok === false ? refuse(429, "rate_limited", "too many summaries: wait a minute") : null;
}

// ---- GET /auth/gateways ---------------------------------------------------------------

async function gateways(env, request, url) {
  const { refusal } = await personOf(request, env, url);
  if (refusal) return refusal;
  const s = peerSettings(env);
  const home = String(env.GATEWAY_PUBLIC_ORIGIN || url.origin).replace(/\/+$/, "");
  const list = [{ id: s.id || null, label: s.id || null, home: true, origin: home }];
  for (const p of s.peers.values()) list.push({ id: p.id, label: p.id, home: false, origin: p.origin, link: p.link });
  return json({ id: s.id || null, gateways: list });
}

// ---- GET /auth/summary ----------------------------------------------------------------

/** The boards this person may use, as `GET /b` gives them to them (the team and guest rules are the board list's own). */
async function boardNames(env, request, url) {
  const inner = new URL(url);
  inner.pathname = "/b";
  inner.search = "";
  const answered = await boardRoutes(env, new Request(inner, { method: "GET", headers: request.headers }), inner);
  if (!answered?.ok) return [];
  const body = await answered.json().catch(() => null);
  return (Array.isArray(body?.boards) ? body.boards : []).map((b) => b?.name).filter((n) => typeof n === "string").slice(0, MAX_BOARDS);
}

/** `{ at, boards: [{ name, newest, mentions, asks }] }` for one caller, held a few seconds. */
async function summaryOf(env, request, url, caller) {
  const key = `${caller.login.toLowerCase()}\u0000${caller.label ?? ""}`;
  const held = own.get(key);
  if (held && Date.now() - held.at < OWN_TTL_MS) return held.value;
  const names = boardsAvailable(env) ? await boardNames(env, request, url) : [];
  const read = await inBatches(names, AT_ONCE, (name) => boardSummary(env, caller, name, (path) => boardCall(env, caller, name, path)).catch(() => ({ name, error: "unavailable" })));
  const value = { at: Date.now(), boards: read.filter(Boolean) };
  remember(own, key, { at: value.at, value });
  return value;
}

async function summary(env, request, url) {
  const { caller, refusal } = await personOf(request, env, url);
  if (refusal) return refusal;
  const slow = await limited(env, caller.login);
  if (slow) return slow;
  return json(await summaryOf(env, request, url, caller));
}

// ---- GET /auth/summary/peers ----------------------------------------------------------

/** The teams `peer` is told this gateway answers for that `login` is in now, by this gateway's own App: `{ teams, unanswered }`. */
async function teamsOf(env, gh, peer, login) {
  const asked = await Promise.all(
    peer.vouch.map(async (key) => {
      const [org, slug] = key.split("/");
      const r = await teamStillOk(env, gh, login, { org, slug, key }).catch(() => ({ ok: false, unanswered: true }));
      return { key, ok: r.ok === true, unanswered: r.unanswered === true };
    }),
  );
  return { teams: asked.filter((a) => a.ok).map((a) => a.key), unanswered: asked.some((a) => a.unanswered) };
}

/** The boards of several answers as one list, a board once (the larger of its counts). */
function mergeBoards(lists) {
  const byName = new Map();
  for (const b of lists.flat()) {
    const before = byName.get(b.name);
    if (!before) byName.set(b.name, b);
    else byName.set(b.name, { ...before, mentions: Math.max(before.mentions ?? 0, b.mentions ?? 0), asks: Math.max(before.asks ?? 0, b.asks ?? 0), newest: before.newest ?? b.newest ?? null });
  }
  return [...byName.values()];
}

const asRow = (v) => ({ name: String(v.name).slice(0, 80), newest: typeof v.newest === "string" ? v.newest.slice(0, 80) : null, mentions: Number.isInteger(v.mentions) ? v.mentions : 0, asks: Number.isInteger(v.asks) ? v.asks : 0, ...(typeof v.error === "string" ? { error: v.error.slice(0, 80) } : {}) });

/** What a peer answered, kept to what this gateway shows: a peer's text is never passed through. */
const boardsOfAnswer = (body) => (Array.isArray(body?.boards) ? body.boards.filter((b) => b && typeof b.name === "string").slice(0, MAX_BOARDS).map(asRow) : []);

async function summaryPeers(env, request, url) {
  const { caller, refusal } = await personOf(request, env, url, { person: true });
  if (refusal) return refusal;
  const slow = await limited(env, caller.login);
  if (slow) return slow;
  const ctx = githubSettings(env).mode === "github" ? await ready(env) : null;
  if (!ctx) return json({ at: Date.now(), peers: [] });
  const login = caller.login.toLowerCase();
  const gh = githubSettings(env);
  const peers = [...ctx.s.peers.values()];
  // Which teams of each peer this person is in (this gateway's own App, now), then ONE round of calls, every one with its limit.
  const teams = await Promise.all(peers.map((p) => (p.link && p.vouch.length ? teamsOf(env, gh, p, login) : Promise.resolve({ teams: [], unanswered: false }))));
  const calls = [];
  peers.forEach((p, i) => {
    for (const team of teams[i].teams) if (calls.length < MAX_CALLS) calls.push({ peer: p, team });
  });
  const answers = await Promise.all(
    calls.map(async ({ peer, team }) => ({
      peer: peer.id,
      r: await callPeer(ctx.identity, peer, { path: "/peers/v1/summary", claims: { act: "call", sub: login, team } }).catch(() => ({ ok: false, reason: "unreachable", detail: "could not ask" })),
    })),
  );
  const now = Date.now();
  const rows = peers.map((p, i) => {
    const mine = answers.filter((a) => a.peer === p.id).map((a) => a.r);
    const good = mine.filter((r) => r.ok && Array.isArray(r.body?.boards));
    const memory = `${p.id}\u0000${login}`;
    if (good.length) {
      const boards = mergeBoards(good.map((r) => boardsOfAnswer(r.body)));
      remember(last, memory, { at: now, boards });
      return { peer: p.id, status: "ok", at: now, boards };
    }
    if (!p.link) return { peer: p.id, status: "not_linked", reason: "link_off", detail: `this gateway does not link to ${p.id}: its entry says link: false`, boards: [] };
    if (!mine.length) {
      const why = teams[i].unanswered ? "GitHub could not say which teams you are in" : p.vouch.length ? `you are in none of the teams this gateway answers for to ${p.id}` : `this gateway answers for no team to ${p.id}`;
      return { peer: p.id, status: teams[i].unanswered ? "unreachable" : "no_teams", reason: teams[i].unanswered ? "teams_unanswered" : "no_teams", detail: why, boards: [] };
    }
    const failed = mine.find((r) => !r.ok) ?? { reason: "bad_answer", detail: "the peer's answer was not a summary" };
    const reason = failed.reason ?? "failed";
    const kept = last.get(memory);
    if (kept && now - kept.at < STALE_MAX_MS) return { peer: p.id, status: "stale", reason, detail: failed.detail ?? null, at: kept.at, age_s: Math.max(0, Math.round((now - kept.at) / 1000)), boards: kept.boards };
    return { peer: p.id, status: reason === "refused" ? "refused" : "unreachable", reason, detail: failed.detail ?? null, boards: [] };
  });
  return json({ at: now, peers: rows });
}

/** `/auth/gateways`, `/auth/summary` and `/auth/summary/peers`, or null for any other path. */
export async function directoryRoutes(env, request, url) {
  const path = url.pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  if (path !== "/auth/gateways" && path !== "/auth/summary" && path !== "/auth/summary/peers") return null;
  if (request.method !== "GET") return refuse(405, "method_not_allowed", "GET");
  try {
    if (path === "/auth/gateways") return await gateways(env, request, url);
    return await (path === "/auth/summary" ? summary : summaryPeers)(env, request, url);
  } catch (e) {
    console.error(JSON.stringify({ event: "directory.error", error: String(e?.message ?? e).slice(0, 200) }));
    return refuse(500, "internal", "internal error");
  }
}
