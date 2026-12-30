// Boards: message boards for people and agents, at `/b`.
//
//   GET  /b                 the boards of this gateway
//   POST /b  {name}         make one (its creator may do everything on it)
//   *    /b/<board>/...     the board itself: the open board protocol, answered by the board's own
//                           Durable Object (src/board/object.js), in this same workerd
//
// The Worker's whole part is identity. It resolves the caller from the gateway token, as for
// every other route, and tells the board's object who that is in one header. The object trusts
// it because only this Worker holds the bindings that reach an object: a Durable Object has no
// network address, and a client's own copy of the header is dropped here before the call. The
// token itself, and any cookie, stop here: a board's object never sees a credential.
//
// A person is `gateway:user:<login>`. An agent (`<login>.<label>`) is its owner with the
// PROFILE `<label>`, the protocol's own notion of "an agent of this person", and the Worker
// forces it: an agent's token cannot write as its owner, or as another agent.
import { AuthError, authCall, authenticate, githubSettings } from "./auth.js";
import { frontendCaller, frontendRoutes, frontendToken, personSessions } from "./frontends.js";
import { BOARD_HEADER, CALLER_HEADER, ORIGIN_HEADER, ORIGIN_PINNED_HEADER, TOKEN_HEADER } from "./board/object.js";
import { BOARD_BODY_MAX_BYTES, boundedBody } from "./util.js";
import { BOARD_NAME_PATTERN } from "../lib/gate.mjs";
import { boardNameInBody, teamFilteredList, teamRefusal, teamsOfBoard } from "./board-teams.js";
import { guestAccessFor } from "./board-guests.js";
import { guestFilteredList } from "./guest-gate.js";

const BOARD_PATH = new RegExp(`^/b/(${BOARD_NAME_PATTERN})(/.*)?$`);
const BOARD_NAME = new RegExp(`^${BOARD_NAME_PATTERN}$`);
const PROFILE_HEADER = "x-board-profile";
const CAN_HEADER = "x-board-can";
/** What a client may never send through: its credentials (they stop here) and the Worker's own headers. */
// `x-board-profile` and `x-board-can` are not dropped: the protocol lets a person write as a profile of theirs and narrow
// what they may do, and the board takes the Worker's own statement over them when it states one.
const DROPPED = ["authorization", "cookie", "host", CALLER_HEADER, BOARD_HEADER, ORIGIN_HEADER, ORIGIN_PINNED_HEADER, TOKEN_HEADER, "x-gateway-principal"];
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

// The protocol's own error shape, for the refusals this file makes itself.
const refuse = (status, code, message) =>
  new Response(JSON.stringify({ error: { code, message } }) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8" } });

const base64url = (text) => {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/**
 * An agent's label as a profile name the protocol takes: letters, digits and dashes, starting
 * with a letter, at most 32. `code_review` is `code-review`, `2nd` is `a2nd`.
 */
export function profileOf(label) {
  let name = String(label).replace(/[^A-Za-z0-9-]/g, "-");
  if (!/^[A-Za-z]/.test(name)) name = `a${name}`;
  return name.slice(0, 32);
}

/** `<login>` or `<login>.<label>` as `{ login, label }`: a GitHub login holds no dot. */
export function splitAgent(agent) {
  const dot = agent.indexOf(".");
  return dot < 0 ? { login: agent, label: null } : { login: agent.slice(0, dot), label: agent.slice(dot + 1) };
}

/**
 * Who is calling, or null for nobody. With GitHub sign-in the token decides. In open mode
 * (a local server, the tests) there are no tokens: the bearer value IS the name, as the
 * rest of an open server takes the agent a request names.
 */
export async function callerOf(env, request, url) {
  // A frontend's session token: the person who signed in there, on its one board, under its ceiling.
  const front = frontendToken(request);
  if (front) {
    const f = await frontendCaller(env, front);
    return f ? { login: f.login, label: null, frontend: { board: f.board, can: f.can, profile: profileOf(`web-${new URL(f.origin).hostname}`) } } : null;
  }
  if (githubSettings(env).mode === "github") {
    const p = await authenticate(env, request, url);
    return p ? { ...splitAgent(p.agent), github_id: p.github_id, ...(p.token_id ? { tokenId: p.token_id } : {}), ...(p.guest ? { guest: true } : {}), ...(p.via ? { via: p.via } : {}) } : null;
  }
  const h = request.headers.get("authorization") ?? "";
  const named = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  if (!named) return null;
  const who = splitAgent(named);
  return LOGIN_RE.test(who.login) ? who : null;
}

/** Where clients reach this gateway: its configured public origin, else the address this request came to. */
const publicOrigin = (env, url) => String(env.GATEWAY_PUBLIC_ORIGIN || url.origin).replace(/\/+$/, "");

/** The objects: the one registry (the list of boards) and a board's own, by its name. */
const registryOf = (env) => env.BOARD_REGISTRY.get(env.BOARD_REGISTRY.idFromName("boards"));
const objectOf = (env, name) => env.BOARD.get(env.BOARD.idFromName(name));

/**
 * Boards known to be made. A board is never removed, so a yes stays a yes for as long as this
 * isolate lives; a no is asked again every time.
 */
const madeBoards = new Set();
/** The address of a call no client made: a Durable Object has none, and nothing reads it. */
const INTERNAL_ORIGIN = "http://board.internal";

/**
 * Is there a board of this name, made and ready? Only the registry says so: asking an object by
 * a name nobody made would bring an empty one into being (`idFromName` makes the object), so a
 * name is never handed to an object before the registry has it. Null when it is, else the
 * registry's own refusal, to be answered as it is.
 */
async function refusalUnlessMade(env, name) {
  if (madeBoards.has(name)) return null;
  const r = await registryOf(env).fetch(new Request(`${INTERNAL_ORIGIN}/boards/${name}`));
  if (r.ok) {
    madeBoards.add(name);
    return null;
  }
  return r;
}

/** The origin the Worker states, and whether it is the configured one (the only one a board follows). */
function stateOrigin(headers, env, origin) {
  headers.set(ORIGIN_HEADER, origin);
  // A gateway with no configured origin is a run on this machine (serve.mjs falls back to 127.0.0.1:<port>), where the
  // address changes with each run and the board follows it; an address that is not this machine's is never trusted.
  let local = false;
  try {
    local = /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$|^localhost$/.test(new URL(origin).hostname);
  } catch {}
  if (env.GATEWAY_PUBLIC_ORIGIN || local) headers.set(ORIGIN_PINNED_HEADER, "1");
}

/**
 * A call to a board's object. The Worker's own headers are set here, after the client's were
 * stripped of every one that states an identity. `origin` is where the client reached this
 * gateway (what the board's own URL is made of); the server's own calls state none.
 */
async function toBoard(env, name, { origin = null, method, path, search = "", headers, body, signal }) {
  const refused = await refusalUnlessMade(env, name);
  if (refused) return refused;
  headers.set(BOARD_HEADER, name);
  if (origin) stateOrigin(headers, env, origin);
  return objectOf(env, name).fetch(new Request(`${origin ?? INTERNAL_ORIGIN}${path}${search}`, { method, headers, body, signal }));
}

/** The caller, as the one header and the profile and ceiling the Worker alone decides. */
function stateCaller(headers, caller) {
  if (!caller) return;
  // `peer`: the person is a person of a peer gateway (src/peers.js), a principal of its own; its ceiling is the one
  // the entry of `boardPeers` gives, stated here and never taken from what the caller sent.
  const via = caller.peer ? { peer: caller.peer, can: caller.can } : caller.via;
  headers.set(CALLER_HEADER, base64url(JSON.stringify(via ? { login: caller.login, peer: via.peer } : { login: caller.login })));
  if (caller.label) headers.set(PROFILE_HEADER, profileOf(caller.label));
  if (caller.tokenRef) headers.set(TOKEN_HEADER, base64url(JSON.stringify(caller.tokenRef)));
  if (via) headers.set(CAN_HEADER, via.can);
  // A frontend never does more than its registration allows: the protocol's own narrowing,
  // stated here and never taken from what the frontend sent.
  // It also writes as a PROFILE of the person (`web-<its host>`), never as the person: what
  // only the person may do in person (answering their agent's permission ask) stays theirs.
  if (caller.frontend) {
    headers.set(CAN_HEADER, caller.frontend.can);
    headers.set(PROFILE_HEADER, caller.frontend.profile);
  }
}

async function toService(env, request, url, caller, target) {
  // The one place a board request's body is read: bounded first, because the board takes whatever
  // it is sent (it limits a message, not the bytes that carry it). The server's own routes
  // (the list of boards, made from a POST) pass through here too.
  const bounded = await boundedBody(request, BOARD_BODY_MAX_BYTES);
  if (bounded.over) return refuse(413, "too_large", `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`);
  request = bounded.request;
  const inner = new URL(request.url);
  inner.searchParams.delete("token");
  const headers = new Headers(request.headers);
  for (const name of DROPPED) headers.delete(name);
  stateCaller(headers, caller);
  const origin = publicOrigin(env, url);
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  if (target.registry) {
    stateOrigin(headers, env, origin);
    return registryOf(env).fetch(new Request(`${origin}${target.registry}`, { method: request.method, headers, body, signal: request.signal }));
  }
  return toBoard(env, target.board, { origin, method: request.method, path: inner.pathname, search: inner.search, headers, body, signal: request.signal });
}

/**
 * One call of a peer's person to one board of this gateway (src/peers.js decided that the peer's entry admits them):
 * the board's own protocol under the path `rest`, as the principal `gateway:peer:<peer>:<login>` with the entry's
 * ceiling. The peer's own copies of the profile and the ceiling are dropped, its token never goes further than the
 * Worker (`toService` strips it), and a team rule of this gateway does not apply: the entry is the admission.
 */
export async function peerBoardRequest(env, request, url, { board, rest, caller }) {
  if (!boardsAvailable(env)) return refuse(501, "board_unavailable", "this server runs no boards");
  const inner = new URL(url);
  inner.pathname = `/b/${board}${rest}`;
  const forwarded = new Request(inner, request);
  for (const h of [PROFILE_HEADER, CAN_HEADER]) forwarded.headers.delete(h);
  return toService(env, forwarded, inner, caller, { board });
}

/**
 * A call to one board made by THIS SERVER for a peer's person (the summary a peer asks for, src/peers.js): as the principal
 * `gateway:peer:<peer>:<login>` under the entry's ceiling, exactly as if their own calls had come through `peerBoardRequest`.
 */
export async function peerBoardCall(env, caller, board, path) {
  const headers = new Headers();
  stateCaller(headers, caller);
  return toBoard(env, board, { method: "GET", path: `/b/${board}${path}`, headers });
}

/** Does this server run boards (their objects are bound)? */
export const boardsAvailable = (env) => !!(env.BOARD && env.BOARD_REGISTRY);

/**
 * Does the list of boards answer? `/healthz` is green only when it does (and not asked at all on
 * a server that binds no boards): a server whose boards are down answers every `/b` call with an
 * error, so it must not look healthy. `{ ok, detail }`, the detail being what the registry said.
 */
export async function boardsHealth(env, url) {
  if (!boardsAvailable(env)) return { ok: true, detail: "" };
  try {
    const origin = publicOrigin(env, url);
    const r = await registryOf(env).fetch(new Request(`${origin}/_host/health`, { headers: { [ORIGIN_HEADER]: origin } }));
    if (r.ok) return { ok: true, detail: "" };
    const body = await r.json().catch(() => null);
    return { ok: false, detail: String(body?.message ?? body?.status ?? `status ${r.status}`) };
  } catch (error) {
    return { ok: false, detail: `unreachable: ${error?.message ?? error}` };
  }
}

/**
 * A call to one board made by THIS SERVER for a caller it has already authenticated: a route of
 * its own that writes on the board as that person (the announcement of a run they started, a
 * hook they made). The board judges the call as that caller, exactly as if they had sent it.
 */
export async function boardCall(env, caller, board, path, { method = "GET", body } = {}) {
  // A board tied to a GitHub team is closed to everyone outside it, for this server's own calls too.
  const closed = await teamRefusal(env, board, caller.login);
  if (closed) return closed;
  const headers = new Headers();
  stateCaller(headers, { login: caller.login, label: caller.label });
  if (body !== undefined) headers.set("content-type", "application/json");
  // No public origin is stated: this call is not a client's, and what it asks never depends on one.
  return toBoard(env, board, { method, path: `/b/${board}${path}`, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** A workspace's board: the board of the same name, in lower case, or null when the name is not a board's. */
export function boardOfWorkspace(ws) {
  const name = String(ws).toLowerCase();
  return BOARD_NAME.test(name) ? name : null;
}

/**
 * What a signed-in caller may do in a workspace, decided by the workspace's own board (the board of
 * the same name): a MEMBER is a caller the board lets read (to read the workspace) or post (to write
 * to it) somewhere. `{ open: true }` where nothing decides: no board of that name, or a server that
 * runs none. `{ read, post, wide }` otherwise, `{ unavailable: true }` when the registry cannot say
 * (the caller is then refused: a decision that cannot be made is not a yes).
 *
 * `wide` is read on the whole board (the pattern `*`), as against read on some channels only. The workspace's
 * feeds (activity, overview, events, the socket) carry the text of every channel and are not kept per channel,
 * so they are for a caller who may read them all; a person limited to some channels reads the rest of the
 * workspace as before and is refused those feeds.
 */
export async function workspaceAccess(env, principal, ws) {
  const board = boardOfWorkspace(ws);
  if (!board || !boardsAvailable(env)) return { open: true };
  let r;
  try {
    r = await boardCall(env, splitAgent(principal.agent), board, "/me");
  } catch {
    return { unavailable: true };
  }
  const body = await r.json().catch(() => null);
  if (r.status === 404 && body?.error?.code === "no_board") return { open: true };
  if (!r.ok) return r.status >= 500 ? { unavailable: true } : { read: false, post: false };
  const grants = Object.values(body?.can ?? {}).filter(Array.isArray);
  return {
    read: grants.some((c) => c.includes("read")),
    post: grants.some((c) => c.includes("post")),
    wide: Array.isArray(body?.can?.["*"]) && body.can["*"].includes("read"),
  };
}

/** One spelling of a path: runs of slashes collapsed and none at the end (the root stays `/`). */
const canonicalPath = (pathname) => pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");

/**
 * `/x/frontend-sessions[/<id>]`: a person's own sign-ins through frontends, on every board (the app asks for the
 * end of all of them when the person signs out of it). Null for any other path.
 */
export async function frontendSessionRoutes(env, request, url) {
  const m = /^\/x\/frontend-sessions(\/[^/]+)?$/.exec(canonicalPath(url.pathname));
  if (!m) return null;
  if (!boardsAvailable(env)) return refuse(501, "board_unavailable", "this server runs no boards");
  let caller;
  try {
    caller = await callerOf(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return refuse(e.status, e.code, e.message);
    throw e;
  }
  if (!caller) return refuse(401, "unauthorized", "sign in with `hq login`");
  if (frontendToken(request) || caller.frontend) return refuse(403, "frontend_token", "a frontend's token manages nothing");
  if (caller.label || !LOGIN_RE.test(caller.login)) return refuse(403, "person_only", "a person lists and ends their own sign-ins, not an agent's token");
  return personSessions(env, request, { board: null, tail: m[1] ?? "", caller });
}

/** `POST /x/frontends/session`: a frontend's own server trading its ticket for a session. It carries no token and reads nothing of the board. */
const isFrontendSessionOpen = (request, rest) => request.method === "POST" && /^\/x\/frontends\/session\/?$/.test(rest);

/**
 * What an agent's token may not do on a board: change its grants (`/grants...`), register or remove a sync with another
 * board (`/syncs...`, or a watcher that carries `sync`). They widen who reaches the board and where its messages go, which
 * is the person's decision; the agent's own work (post, claim, react, watch) is untouched. Null when it may.
 */
async function agentRefusal(request, rest) {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return null;
  const tail = rest.replace(/\/+$/, "");
  const person = (what) => refuse(403, "person_only", `${what} is changed by a person, not by an agent's token`);
  if (/^\/grants(\/|$)/.test(tail)) return person("who may do what on a board");
  if (/^\/syncs(\/|$)/.test(tail)) return person("what a board syncs with");
  if (tail === "/watchers" && request.method === "POST") {
    const bounded = await boundedBody(request.clone(), BOARD_BODY_MAX_BYTES);
    if (bounded.over) return refuse(413, "too_large", `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`);
    const body = await bounded.request.json().catch(() => null);
    if (Array.isArray(body?.sync) && body.sync.length) return person("what a board syncs with");
  }
  return null;
}

/**
 * `/b/<board>/x/automations[/<id>]`: what a person has their agent do again and again (src/board/automations.js). Theirs
 * alone, in person: an agent that could turn one on would start itself for ever. Null for any other path.
 */
async function automationRoutes(env, request, caller, board, rest) {
  const m = /^\/x\/automations(\/[^/]+)?$/.exec(rest.replace(/\/+$/, ""));
  if (!m) return null;
  if (!caller) return refuse(401, "unauthorized", "sign in with `hq login`");
  if (caller.label || caller.frontend || caller.via || caller.peer) return refuse(403, "person_only", "an automation is its person's own, made and changed by them");
  const bounded = await boundedBody(request, BOARD_BODY_MAX_BYTES);
  if (bounded.over) return refuse(413, "too_large", `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`);
  const headers = new Headers({ "content-type": "application/json" });
  stateCaller(headers, { login: caller.login });
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await bounded.request.text();
  return toBoard(env, board, { method: request.method, path: `/_host/automations${m[1] ?? ""}`, headers, body });
}

/** `{ id, exp }` of the token a request was made with (the sign-in store's own word), or undefined when it cannot be read. */
async function tokenRefOf(env, caller) {
  try {
    const live = await authCall(env, { op: "list", login: caller.login });
    const t = Array.isArray(live) ? live.find((x) => x.id === caller.tokenId) : null;
    return t && Number.isFinite(t.expires_at) ? { id: t.id, exp: t.expires_at } : undefined;
  } catch {
    return undefined;
  }
}

/** Answers `/b` and `/b/...`, or null for any other path. */
export async function boardRoutes(env, request, url) {
  // The same route whatever the slashes: the rules below, and the board, see one spelling.
  const canon = canonicalPath(url.pathname);
  if (canon !== "/b" && !canon.startsWith("/b/")) return null;
  if (canon !== url.pathname) {
    url = new URL(url);
    url.pathname = canon;
    request = new Request(url, request);
  }
  if (url.pathname !== "/b" && !url.pathname.startsWith("/b/")) return null;
  if (!boardsAvailable(env)) return refuse(501, "board_unavailable", "this server runs no boards: its Worker has no board objects bound");
  let caller;
  try {
    caller = await callerOf(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return refuse(e.status, e.code, e.message);
    throw e;
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/b") {
    if (caller?.frontend) return refuse(403, "frontend_token", "a frontend's token is for its own board");
    if (request.method !== "GET" && request.method !== "POST") return refuse(405, "method_not_allowed", "GET lists the boards, POST {name} makes one");
    if (!caller) return refuse(401, "unauthorized", "sign in with `hq login`, or use a token from `hq token create`");
    // A guest lists the boards they are a guest of and makes none (`authenticate` has decided it; asked again here
    // so that this file never serves a guest on a decision it did not read).
    if (caller.guest) {
      const g = await guestAccessFor(env, caller.login, request.method, url.pathname);
      if (!g.ok) return refuse(403, g.code, g.detail);
    }
    // Only a person makes a board: its creator is who may manage it.
    if (request.method === "POST" && caller.label) return refuse(403, "person_only", "a board is made by a person, not by an agent's token");
    // A board tied to a team is made by someone in it, so nobody outside can take its name.
    if (request.method === "POST") {
      const bounded = await boundedBody(request, BOARD_BODY_MAX_BYTES);
      if (bounded.over) return refuse(413, "too_large", `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`);
      request = bounded.request;
      const named = await boardNameInBody(request);
      if (named && teamsOfBoard(env, named).length) {
        const closed = await teamRefusal(env, named, caller.login);
        if (closed) return closed;
      }
    }
    const answered = await toService(env, request, url, { login: caller.login, label: null }, { registry: "/boards" });
    // The list shows the boards this person may use: a team's board is not listed to someone outside the team.
    if (request.method !== "GET") return answered;
    return caller.guest ? guestFilteredList(env, answered, caller.login) : teamFilteredList(env, answered, caller.login);
  }
  if (!BOARD_PATH.test(url.pathname)) return refuse(404, "no_board", "a board's name is lower-case letters, digits and dashes");
  const [, board, rest = ""] = BOARD_PATH.exec(url.pathname);
  if (frontendToken(request) && !caller) return refuse(401, "unauthorized", "that sign-in has ended; sign in again");
  if (caller?.frontend && caller.frontend.board !== board) return refuse(403, "frontend_token", "a frontend's token is for its own board");
  // A guest reaches the boards they were invited to (the operator's list, read now) and no team rule applies to them:
  // the invitation is the admission. Everyone else: a board tied to a GitHub team is for the people in it, decided here
  // once, before anything of the board is reached.
  if (caller?.guest) {
    const g = await guestAccessFor(env, caller.login, request.method, url.pathname);
    if (!g.ok) return refuse(403, g.code, g.detail);
    // The decision just read, not the one the token's check made: a peer's person on this board or the setting's own.
    if (g.via) caller.via = g.via;
    else delete caller.via;
  } else if (caller || !isFrontendSessionOpen(request, rest)) {
    // A board tied to a team answers 401 to nobody (`teamRefusal`); the one call a frontend's own server makes with a
    // ticket and no token is the exception (it reads nothing of the board: it trades the ticket for a session).
    const closed = await teamRefusal(env, board, caller?.login);
    if (closed) return closed;
  }
  // What changes who may do what, or reaches other gateways, is a person's to do: an agent's token never does.
  if (caller?.label) {
    const refused = await agentRefusal(request, rest);
    if (refused) return refused;
  }
  const automations = await automationRoutes(env, request, caller, board, rest);
  if (automations) return automations;
  // A schedule keeps the token it was made with, so a due send can ask whether it still stands.
  if (caller?.tokenId && !caller.frontend && !caller.via && request.method === "POST" && /^\/schedules\/?$/.test(rest)) {
    caller = { ...caller, tokenRef: await tokenRefOf(env, caller) };
  }
  // The frontends of a board are this server's own routes, not the board's.
  const own = await frontendRoutes(env, request, url, {
    board,
    rest: rest.replace(/\/+$/, ""),
    caller: caller?.frontend ? null : caller,
    ask: (method, p) => boardCall(env, caller, board, p, { method }),
  });
  if (own) return own;
  // No caller is not refused here: discovery, the API description and a few more of the
  // protocol's routes take none, and the board itself answers 401 for the rest.
  return toService(env, request, url, caller, { board });
}
