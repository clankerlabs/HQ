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
import { accessStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import { AuthError } from "../auth/errors.ts";
import { githubSettings, podSettings } from "../auth/settings.ts";
import type { Env, Settings } from "../shared/env.ts";
import { boundedBody } from "../shared/body.ts";
import { bearer, envelope, json, Refused } from "../shared/http.ts";
import { type JsonObject, readObject, string } from "../shared/json.ts";
import type { AskBoard } from "./call.ts";
import {
  FRONTEND_TOKEN_PREFIX,
  FRONTENDS_PER_BOARD,
} from "./frontend-store.ts";

/** What a frontend may do unless its registration says otherwise: what a member does, in every channel. */
export const FRONTEND_DEFAULT_CAN = "*=read,post,react,label";
const CAN_MAX = 1000;
const PERMISSIONS = ["read", "post", "react", "label", "sync", "manage", "all"];
const PATTERN_RE = /^(?:\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?)$/;
const TICKET_RE = /^cft_[A-Za-z0-9_-]{20,64}$/;
const SESSION_ID_RE = /^s[0-9a-f]{12}$/;
/** What a request about frontends carries is short, and a ticket is sent by nobody who is signed in yet. */
const FRONTEND_BODY_MAX_BYTES = 4096;

/** The person a call is made by, with their own gateway token. */
export interface FrontendPerson {
  readonly login: string;
  readonly github_id: number;
}

/** The bearer a request carries when it is a frontend's session token, else null. */
export function frontendToken(request: Request): string | null {
  const token = bearer(request);
  return token?.startsWith(FRONTEND_TOKEN_PREFIX) ? token : null;
}

/**
 * Who a frontend's session token is, on which board and under which ceiling, or null. A person who lost their access to
 * this server loses the frontend with it (the same recheck as a token's).
 */
export async function frontendCaller(env: Env, token: string) {
  const found = await authStore(env).frontends.verify(token);
  if (!found) return null;
  const access = await accessStillOk(env, githubSettings(env), found);
  if (!access.ok) throw new AuthError(403, "no_repo_access", access.detail);
  const { login, board, can, origin } = found;
  return { login, board, can, origin };
}

const badOrigin = (why: string): Refused => new Refused(400, "bad_origin", why);
/**
 * An origin a frontend may be served from: `https://host[:port]` and nothing more, never under this server's own zone.
 * Plain http is taken for this machine only (a frontend being developed).
 */
export function frontendOrigin(env: Settings, value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url)
    throw badOrigin(
      "`origin` is the frontend's address, like https://board.example.org",
    );
  if (url.origin !== value)
    throw badOrigin(
      "`origin` is a scheme and a host and nothing more, like https://board.example.org",
    );
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw badOrigin("a frontend is served over https");
  const { zone } = podSettings(env);
  // `host.` and `host` are one server: the trailing dot of a fully qualified name does not step out of the zone.
  const host = url.hostname.replace(/\.$/, "");
  if (zone && !local && (host === zone || host.endsWith(`.${zone}`)))
    throw badOrigin(
      `a frontend lives on its owner's own address, not under ${zone}`,
    );
  return url.origin;
}

const badCan = (why: string): Refused => new Refused(400, "bad_can", why);
/** A ceiling in the protocol's own form (`dev/=read,post;ci/=read`), checked enough to store. */
export function frontendCan(value: unknown): string {
  if (value === undefined || value === null || value === "")
    return FRONTEND_DEFAULT_CAN;
  if (typeof value !== "string" || value.length > CAN_MAX)
    throw badCan(`\`can\` is at most ${CAN_MAX} characters`);
  const entries = value
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length)
    throw badCan("`can` lists what the frontend may do, like dev/=read,post");
  const patterns = new Set<string>();
  for (const entry of entries) {
    const [, pattern, permissions] = /^([^=]+?)\s*=(.*)$/.exec(entry) ?? [];
    if (pattern === undefined || permissions === undefined)
      throw badCan(
        `\`can\` entry ${entry} is pattern=permissions, like dev/=read,post`,
      );
    if (!PATTERN_RE.test(pattern) || patterns.has(pattern))
      throw badCan(
        `\`can\` names ${pattern} twice or it is not a channel pattern`,
      );
    patterns.add(pattern);
    const allowed = permissions.split(",").map((p) => p.trim());
    if (
      allowed.some((p) => !PERMISSIONS.includes(p)) ||
      (allowed.includes("all") && allowed.length > 1)
    )
      throw badCan(
        `\`can\` entry ${entry} lists read, post, react, label, sync, manage, or all`,
      );
  }
  return entries.join(";");
}

/** A person's own sign-ins through frontends: `id` names one, `board` narrows to one board. */
export async function personSessions(
  env: Env,
  request: Request,
  login: string,
  { board, id }: { board: string | null; id: string | null },
): Promise<Response> {
  if (id !== null && !SESSION_ID_RE.test(id))
    throw new Refused(404, "not_found", "no such sign-in");
  const { frontends } = authStore(env);
  if (request.method === "GET" && id === null)
    return json({ sessions: await frontends.sessions(login, board) });
  if (request.method !== "DELETE")
    throw new Refused(
      405,
      "method_not_allowed",
      "GET lists your sign-ins, DELETE ends them (or one: DELETE .../<id>)",
    );
  const revoked = await frontends.endSessions(login, board, id);
  if (id !== null && revoked === 0)
    throw new Refused(404, "not_found", "no such sign-in of yours");
  return json({ revoked });
}

/**
 * Answers `/b/<board>/x/frontends…`, or null for any other path under the board. `person` is who the gateway token names,
 * null for nobody; an agent's token has none (`agent`). `ask` asks the board itself as that person.
 */
export async function frontendRoutes(
  env: Env,
  request: Request,
  url: URL,
  {
    board,
    rest,
    person,
    agent,
    ask,
  }: {
    board: string;
    rest: string;
    person: FrontendPerson | null;
    agent: boolean;
    ask: AskBoard;
  },
): Promise<Response | null> {
  const tail = /^\/x\/frontends(\/.*)?$/.exec(rest);
  if (!tail) return null;
  try {
    return await answer(env, request, url, {
      board,
      path: tail[1] ?? "",
      person,
      agent,
      ask,
    });
  } catch (e) {
    if (e instanceof Refused) return envelope(e.status, e.code, e.message);
    throw e;
  }
}

/** What a request about frontends carries: an origin, a ticket, a short list. */
async function bodyOf(request: Request): Promise<JsonObject> {
  const bounded = await boundedBody(request, FRONTEND_BODY_MAX_BYTES);
  if (!bounded)
    throw new Refused(
      413,
      "too_large",
      "a request about frontends is a few hundred bytes",
    );
  return readObject(bounded);
}

async function answer(
  env: Env,
  request: Request,
  url: URL,
  {
    board,
    path,
    person,
    agent,
    ask,
  }: {
    board: string;
    path: string;
    person: FrontendPerson | null;
    agent: boolean;
    ask: AskBoard;
  },
): Promise<Response> {
  const { frontends } = authStore(env);
  const { method } = request;

  // The frontend's own server: the ticket, then the session's token, is its whole credential.
  if (path === "/session" && method === "POST") {
    const ticket = string((await bodyOf(request)).ticket);
    if (!TICKET_RE.test(ticket))
      throw new Refused(
        400,
        "bad_ticket",
        "`ticket` is the one the sign-in came back with",
      );
    const session = await frontends.open(board, ticket);
    if (!session)
      throw new Refused(
        401,
        "ticket_refused",
        "that ticket is spent, expired or not this board's; sign in again",
      );
    const { token, login, expires_at, frontend } = session;
    return json(
      {
        token,
        board,
        login,
        can: frontend.can,
        origin: frontend.origin,
        expiresAt: expires_at,
      },
      201,
    );
  }
  if (path === "/session" && method === "DELETE") {
    const token = frontendToken(request);
    if (!token)
      throw new Refused(
        401,
        "unauthorized",
        "send the frontend's session token",
      );
    return json({ signedOut: await frontends.signOut(token) });
  }

  // Everything else is a person, with their own gateway token.
  if (frontendToken(request))
    throw new Refused(
      403,
      "frontend_token",
      "a frontend's token reads and writes its board; it manages nothing",
    );
  if (agent)
    throw new Refused(
      403,
      "person_only",
      "a frontend is registered and signed in to by a person, not by an agent's token",
    );
  if (!person)
    throw new Refused(401, "unauthorized", "sign in with `hq login`");

  const sessions = /^\/sessions(?:\/([^/]+))?$/.exec(path);
  if (sessions)
    return personSessions(env, request, person.login, {
      board,
      id: sessions[1] ?? null,
    });

  if (path === "/ticket" && method === "POST") {
    const origin = frontendOrigin(env, (await bodyOf(request)).origin);
    await assertOnBoard(ask);
    const made = await frontends.ticket(board, origin, person);
    if (!made) throw noFrontend(origin);
    return json(
      {
        ticket: made.ticket,
        origin,
        board,
        can: made.frontend.can,
        expiresAt: made.expires_at,
      },
      201,
    );
  }
  if (path === "" && method === "GET" && url.searchParams.has("origin")) {
    const origin = frontendOrigin(env, url.searchParams.get("origin"));
    await assertOnBoard(ask);
    const frontend = await frontends.find(board, origin);
    if (!frontend) throw noFrontend(origin);
    return json({ frontend });
  }

  // Managing the list is managing the board: whoever may list its grants.
  const grants = await ask("GET", "/grants");
  if (grants.status === 404)
    throw new Refused(404, "no_board", "no such board");
  if (!grants.ok)
    throw new Refused(
      403,
      "not_allowed",
      "registering a frontend takes managing the board",
    );

  if (path === "" && method === "GET")
    return json({ frontends: await frontends.list(board) });
  if (path === "" && method === "POST") {
    const body = await bodyOf(request);
    const origin = frontendOrigin(env, body.origin);
    const made = await frontends.add(board, {
      origin,
      can: frontendCan(body.can),
      login: person.login,
    });
    if (!made)
      throw new Refused(
        409,
        "too_many",
        `a board holds at most ${FRONTENDS_PER_BOARD} frontends`,
      );
    return json(made, made.created ? 201 : 200);
  }
  const id = /^\/(f[0-9a-f]{12})$/.exec(path)?.[1];
  if (id && method === "DELETE") {
    if (!(await frontends.remove(board, id)))
      throw new Refused(404, "no_frontend", "no such frontend on this board");
    return json({ removed: true });
  }
  throw new Refused(
    404,
    "not_found",
    "GET or POST /x/frontends, DELETE /x/frontends/<id>, POST /x/frontends/ticket, POST or DELETE /x/frontends/session",
  );
}

const noFrontend = (origin: string): Refused =>
  new Refused(404, "no_frontend", `${origin} is not a frontend of this board`);

/** The person must be on the board at all: the board answers for them. */
async function assertOnBoard(ask: AskBoard): Promise<void> {
  const me = await ask("GET", "/me");
  if (!me.ok)
    throw new Refused(
      me.status === 404 ? 404 : 403,
      me.status === 404 ? "no_board" : "not_allowed",
      "no such board for you",
    );
}
