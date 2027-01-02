// Boards: message boards for people and agents, at `/b`.
//
//   GET  /b                 the boards of this gateway
//   POST /b  {name}         make one (its creator may do everything on it)
//   *    /b/<board>/...     the board itself: the open board protocol, answered by the board's own
//                           Durable Object (src/board/object.ts), in this same workerd
//
// The Worker's whole part is identity. It resolves the caller from the gateway token, as for every other route, and tells
// the board's object who that is (src/board/caller.ts). The token itself, and any cookie, stop here: a board's object
// never sees a credential.
import { authStore } from "../auth/client.ts";
import { AuthError } from "../auth/errors.ts";
import { githubApp } from "../auth/github-app.ts";
import { authenticate } from "../auth/principal.ts";
import { githubSettings, publicOrigin } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { BOARD_BODY_MAX_BYTES, boundedBody } from "../shared/body.ts";
import { BOARD_NAME_PATTERN } from "../shared/gate.ts";
import {
  bearer,
  canonicalPath,
  envelope,
  json,
  Refused,
} from "../shared/http.ts";
import { list, readObject, string } from "../shared/json.ts";
import { LOGIN_RE } from "../shared/names.ts";
import {
  boardsAvailable,
  callBoard,
  forwardToBoard,
  registryOf,
} from "./call.ts";
import {
  type BoardCaller,
  CAN_HEADER,
  profileOf,
  splitAgent,
  type TokenReference,
} from "./caller.ts";
import {
  frontendCaller,
  frontendRoutes,
  frontendToken,
  personSessions,
} from "./frontends.ts";
import { guestAccess } from "./guests.ts";
import {
  outsideTeam,
  teamOfBoard,
  teamOfKey,
  teamRefusal,
  type Team,
} from "./teams.ts";
import { visibleBoards } from "./visible.ts";
import { acceptShare, remoteBoard } from "../shares/remote.ts";
import { boardShares, sharedChannels } from "../shares/routes.ts";

const BOARD_PATH = new RegExp(`^/b/(${BOARD_NAME_PATTERN})(/.*)?$`);

/** Who is calling, and what this file alone needs to know of them. */
export interface Caller extends BoardCaller {
  readonly github_id?: number;
  readonly token_id?: string;
  readonly guest?: true;
}

/**
 * Who is calling, or null for nobody. With GitHub sign-in the token decides. In open mode (a local server, the tests) there
 * are no tokens: the bearer value IS the name, as the rest of an open server takes the agent a request names.
 */
async function callerOf(
  env: Env,
  request: Request,
  url: URL,
): Promise<Caller | null> {
  // A frontend's session token: the person who signed in there, on its one board, under its ceiling.
  const session = frontendToken(request);
  if (session) {
    const found = await frontendCaller(env, session);
    if (!found) return null;
    const { login, board, can, origin } = found;
    return {
      login,
      label: null,
      frontend: {
        board,
        can,
        profile: profileOf(`web-${new URL(origin).hostname}`),
      },
    };
  }
  if (githubSettings(env).mode === "github") {
    const principal = await authenticate(env, request, url);
    if (!principal) return null;
    return {
      ...splitAgent(principal.agent),
      github_id: principal.github_id,
      ...(principal.token_id ? { token_id: principal.token_id } : {}),
      ...(principal.guest ? { guest: true } : {}),
    };
  }
  const named = splitAgent(bearer(request) ?? "");
  return LOGIN_RE.test(named.login) ? named : null;
}

const personOnly = (why: string): Refused =>
  new Refused(403, "person_only", why);
const signedOut = (): Refused =>
  new Refused(401, "unauthorized", "sign in with `hq login`");

/** Runs a board route: what it refuses is said in the protocol's own form. */
async function answered(
  env: Env,
  work: () => Promise<Response>,
): Promise<Response> {
  if (!boardsAvailable(env))
    return envelope(501, "board_unavailable", "this server runs no boards");
  try {
    return await work();
  } catch (e) {
    if (e instanceof Refused) return envelope(e.status, e.code, e.message);
    throw e;
  }
}

/** The request with its body bounded: the board takes whatever it is sent (it limits a message, not the bytes that carry it). */
async function bounded(request: Request): Promise<Request> {
  const read = await boundedBody(request, BOARD_BODY_MAX_BYTES);
  if (!read)
    throw new Refused(
      413,
      "too_large",
      `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`,
    );
  return read;
}

/**
 * `/x/frontend-sessions[/<id>]`: a person's own sign-ins through frontends, on every board (the app asks for the end of all
 * of them when the person signs out of it). Null for any other path.
 */
export async function frontendSessionRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const path = /^\/x\/frontend-sessions(?:\/([^/]+))?$/.exec(
    canonicalPath(url.pathname),
  );
  if (!path) return null;
  return answered(env, async () => {
    const caller = await callerOf(env, request, url);
    if (!caller) throw signedOut();
    if (caller.frontend)
      throw new Refused(
        403,
        "frontend_token",
        "a frontend's token manages nothing",
      );
    if (caller.label)
      throw personOnly(
        "a person lists and ends their own sign-ins, not an agent's token",
      );
    return personSessions(env, request, caller.login, {
      board: null,
      id: path[1] ?? null,
    });
  });
}

/** Answers `/b` and `/b/...`, or null for any other path. */
export async function boardRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  // The same route whatever the slashes: the rules below, and the board, see one spelling.
  const path = canonicalPath(url.pathname);
  if (path !== "/b" && !path.startsWith("/b/")) return null;
  return answered(env, async () => {
    const caller = await callerOf(env, request, url);
    if (path === "/b") return theBoards(env, request, url, caller);
    const [, board, rest = ""] = BOARD_PATH.exec(path) ?? [];
    if (!board)
      throw new Refused(
        404,
        "no_board",
        "a board's name is lower-case letters, digits and dashes",
      );
    const canonical = new URL(url);
    canonical.pathname = path;
    return oneBoard(env, request, canonical, { caller, board, rest });
  });
}

/** `GET /b` lists the boards the caller may use, `POST /b {name}` makes one, `POST /b {link}` adds a channel of another company's HQ. */
async function theBoards(
  env: Env,
  request: Request,
  url: URL,
  caller: Caller | null,
): Promise<Response> {
  if (caller?.frontend)
    throw new Refused(
      403,
      "frontend_token",
      "a frontend's token is for its own board",
    );
  if (request.method !== "GET" && request.method !== "POST")
    throw new Refused(
      405,
      "method_not_allowed",
      "GET lists the boards, POST {name} makes one, POST {link} adds another company's channel",
    );
  if (!caller)
    throw new Refused(
      401,
      "unauthorized",
      "sign in with `hq login`, or use a token from `hq token create`",
    );
  // A guest lists the boards they are a guest of and makes none (`authenticate` has decided it; asked again here so that
  // this file never serves a guest on a decision it did not read).
  if (caller.guest) assertGuest(env, caller.login, request.method, "/b");
  const origin = publicOrigin(env, url);
  if (request.method === "GET")
    return json({ boards: await visibleBoards(env, caller, origin) });

  // Only a person makes a board: its creator is who may manage it.
  if (caller.label)
    throw personOnly("a board is made by a person, not by an agent's token");
  const body = await readObject(await bounded(request));
  const link = string(body.link);
  const name = string(body.name);
  // A team's board is made by someone in the team.
  const team = teamAsked(env, body.team);
  const outside =
    team &&
    (await outsideTeam(env, name || "this channel", team, caller.login));
  if (outside) return outside;
  if (link)
    return acceptShare(env, caller, origin, { link, team: team?.key ?? null });
  const taken = await teamRefusal(env, name, caller.login);
  if (taken) return taken;
  const made = await registryOf(env).create(
    name,
    caller.login.toLowerCase(),
    origin,
    team?.key ?? null,
  );
  if (!("refused" in made)) return json(made, made.created ? 201 : 200);
  if (made.refused === "board_unfinished")
    throw new Refused(
      500,
      made.refused,
      "the board is registered but its access is not set up yet; ask again",
    );
  if (made.refused === "name_taken")
    throw new Refused(
      409,
      made.refused,
      "a channel of another company has that name here: choose another one",
    );
  throw new Refused(
    400,
    made.refused,
    "a board's name is 1 to 63 lower-case letters, digits and dashes, and starts with a letter or a digit",
  );
}

/** The team a person asks a board to be for: null for everyone here. */
function teamAsked(env: Env, asked: unknown): Team | null {
  if (asked === undefined || asked === null) return null;
  const team = teamOfKey(string(asked));
  if (!team || !githubSettings(env).orgs.includes(team.org))
    throw new Refused(
      400,
      "invalid_team",
      "team is `org/team-slug`, in an organisation that admits people to this gateway",
    );
  return team;
}

/** `POST /b/<board>/x/team {team}`: the person who made a board says who it is for, a team they are in or everyone here. */
async function changeTeam(
  env: Env,
  request: Request,
  caller: Caller | null,
  board: string,
): Promise<Response> {
  if (!caller || caller.label || caller.frontend || caller.guest)
    throw personOnly("who a board is for is a person's choice");
  const team = teamAsked(env, (await readObject(await bounded(request))).team);
  const outside = team && (await outsideTeam(env, board, team, caller.login));
  if (outside) return outside;
  const changed = await registryOf(env).setTeam(
    board,
    caller.login.toLowerCase(),
    team?.key ?? null,
  );
  if (!changed)
    throw new Refused(
      403,
      "not_maker",
      "only the person who made a board says who it is for",
    );
  return json({ team: team?.key ?? null });
}

/** `GET /b/<board>/x/people`: the people of the board's team; null when it is for everyone, or GitHub does not say. */
async function peopleOfTeam(env: Env, board: string): Promise<Response> {
  const team = await teamOfBoard(env, board);
  const people =
    team && (await githubApp(env)?.teamPeople(team.org, team.slug));
  return json({ people: people ?? null });
}

/** Throws the refusal of a guest who is not let in. */
function assertGuest(
  env: Env,
  login: string,
  method: string,
  path: string,
): void {
  const access = guestAccess(env, login, method, path);
  if (!access.ok) throw new AuthError(403, access.code, access.detail);
}

/** `POST /x/frontends/session`: a frontend's own server trading its ticket for a session. It carries no token and reads nothing of the board. */
const opensFrontendSession = (request: Request, rest: string): boolean =>
  request.method === "POST" && rest === "/x/frontends/session";

async function oneBoard(
  env: Env,
  incoming: Request,
  url: URL,
  {
    caller: who,
    board,
    rest,
  }: { caller: Caller | null; board: string; rest: string },
): Promise<Response> {
  let request = incoming;
  let caller = who;
  if (frontendToken(request) && !caller && !(rest === "/x/frontends/session"))
    throw new Refused(
      401,
      "unauthorized",
      "that sign-in has ended; sign in again",
    );
  if (caller?.frontend && caller.frontend.board !== board)
    throw new Refused(
      403,
      "frontend_token",
      "a frontend's token is for its own board",
    );

  // Before the team's rule: a team that is gone from GitHub closes its board to the one who can name another, too.
  if (rest === "/x/team" && request.method === "POST")
    return changeTeam(env, request, caller, board);

  // A guest reaches the boards they were invited to (the operator's list, read now) and no team rule applies to them: the
  // invitation is the admission. Everyone else: a board tied to a GitHub team is for the people in it, decided here once,
  // before anything of the board is reached.
  if (caller?.guest) {
    assertGuest(env, caller.login, request.method, url.pathname);
  } else if (caller || !opensFrontendSession(request, rest)) {
    const closed = await teamRefusal(env, board, caller?.login ?? null);
    if (closed) return closed;
  }

  if (
    rest === "/x/people" &&
    request.method === "GET" &&
    caller &&
    !caller.guest
  )
    return peopleOfTeam(env, board);

  const remote = await registryOf(env).remoteOf(board);
  if (remote)
    return remoteBoard(env, request, url, { caller, board, remote, rest });

  if (caller?.label) {
    request = await bounded(request);
    await assertAgentMay(request, rest);
    caller = { ...caller, ...(await agentCeiling(env, request, board)) };
  }

  const shares = /^\/x\/shares(?:\/([^/]+))?$/.exec(rest);
  if (shares)
    return boardShares(env, await bounded(request), publicOrigin(env, url), {
      caller,
      board,
      id: shares[1] ?? null,
    });

  const automation = /^\/x\/automations(?:\/([^/]+))?$/.exec(rest);
  if (automation)
    return automations(env, request, caller, board, automation[1] ?? null);

  if (rest === "/x/team-knowledge")
    return teamKnowledge(env, request, caller, url, board);

  // The frontends of a board are this server's own routes, not the board's.
  const person =
    caller && !caller.frontend && !caller.label
      ? { login: caller.login, github_id: caller.github_id ?? 0 }
      : null;
  const frontends = await frontendRoutes(env, request, url, {
    board,
    rest,
    person,
    agent: !!caller?.label,
    ask: (method, path, body) =>
      person
        ? callBoard(
            env,
            { login: person.login, label: null },
            board,
            method,
            path,
            body,
          )
        : Promise.reject(new Error("nobody is signed in")),
  });
  if (frontends) return frontends;

  // A schedule keeps the token it was made with, so a due send can ask whether it still stands.
  if (
    caller?.token_id &&
    !caller.via &&
    request.method === "POST" &&
    rest === "/schedules"
  ) {
    const tokenReference = await referenceOf(
      env,
      caller.login,
      caller.token_id,
    );
    if (tokenReference) caller = { ...caller, tokenReference };
  }
  // No caller is not refused here: discovery, the API description and a few more of the protocol's routes take none, and
  // the board itself answers 401 for the rest.
  return forwardToBoard(env, request, url, caller, board);
}

/**
 * An agent writes nothing in a channel another company reads: it knows code they must not learn of. One that has narrowed
 * itself is refused to write on such a board, since the protocol takes one ceiling.
 */
async function agentCeiling(
  env: Env,
  request: Request,
  board: string,
): Promise<Pick<Caller, "readsOnly">> {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return {};
  const readsOnly = await sharedChannels(env, board);
  if (readsOnly.length && request.headers.has(CAN_HEADER))
    throw new Refused(
      403,
      "shared_board",
      "a channel of this board is shared with another company, and a narrowed token writes on no such board",
    );
  return { readsOnly };
}

/**
 * What an agent's token may not do on a board: change its grants (`/grants...`), register or remove a sync with another
 * board (`/syncs...`, or a watcher that carries `sync`). They widen who reaches the board and where its messages go, which
 * is the person's decision; the agent's own work (post, claim, react, watch) is untouched.
 */
async function assertAgentMay(request: Request, rest: string): Promise<void> {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  if (/^\/grants(\/|$)/.test(rest))
    throw personOnly(
      "who may do what on a board is changed by a person, not by an agent's token",
    );
  const syncs =
    /^\/syncs(\/|$)/.test(rest) ||
    (rest === "/watchers" &&
      request.method === "POST" &&
      list((await readObject(request.clone() as Request)).sync).length > 0);
  if (syncs)
    throw personOnly(
      "what a board syncs with is changed by a person, not by an agent's token",
    );
}

/**
 * `/b/<board>/x/automations[/<id>]`: what a person has their agent do again and again (src/board/automations.ts). Theirs
 * alone, in person: an agent that could turn one on would start itself for ever.
 */
async function automations(
  env: Env,
  request: Request,
  caller: Caller | null,
  board: string,
  id: string | null,
): Promise<Response> {
  if (!caller) throw signedOut();
  if (caller.label || caller.frontend || caller.via)
    throw personOnly(
      "an automation is its person's own, made and changed by them",
    );
  const body =
    request.method === "GET" ? {} : await readObject(await bounded(request));
  if (!(await registryOf(env).has(board)))
    throw new Refused(404, "no_board", `there is no board named ${board} here`);
  return env.BOARD.getByName(board).automations(
    caller.login,
    request.method,
    id,
    body,
  );
}

/** `GET /b/<board>/x/team-knowledge[?text=]`: what the team knows, for the agents of its own people (src/board/team-knowledge.ts). */
async function teamKnowledge(
  env: Env,
  request: Request,
  caller: Caller | null,
  url: URL,
  board: string,
): Promise<Response> {
  if (!caller) throw signedOut();
  if (caller.frontend || caller.via || caller.guest)
    throw new Refused(403, "members_only", "this is for the team's own people");
  if (request.method !== "GET")
    throw new Refused(405, "method_not_allowed", "GET");
  if (!(await registryOf(env).has(board)))
    throw new Refused(404, "no_board", `there is no board named ${board} here`);
  return env.BOARD.getByName(board).team(
    caller.login,
    url.searchParams.get("text"),
  );
}

/** The token a request was made with, in the sign-in store's own word; null when it cannot be read. */
async function referenceOf(
  env: Env,
  login: string,
  tokenId: string,
): Promise<TokenReference | null> {
  const live = await authStore(env)
    .tokens.list(login)
    .catch(() => []);
  const token = live.find((t) => t.id === tokenId);
  return token ? { id: token.id, exp: token.expires_at } : null;
}
