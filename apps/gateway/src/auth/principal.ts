// Who is behind a request: the holder of a gateway token, or of a socket's ticket.
import { guestAccessFor, type PeerVia } from "../board/guests.ts";
import type { Env } from "../shared/env.ts";
import { bearer } from "../shared/http.ts";
import { accessStillOk } from "./access.ts";
import { authStore } from "./client.ts";
import { AuthError, type Person } from "./errors.ts";
import { assertGateUsable } from "./gates.ts";
import { gated, type GithubSettings, githubSettings } from "./settings.ts";
import { TICKET_SHAPE } from "./tickets.ts";

export interface Principal extends Person {
  /** `<login>`, or `<login>.<label>` for an agent of theirs. */
  readonly agent: string;
  /** Null for a socket's ticket: there is no token to end. */
  readonly token_id: string | null;
  /** A guest of a board (GATEWAY_BOARD_GUESTS, or a peer's team), not a member. */
  readonly guest?: true;
  /** The peer whose team gives a guest the board they asked for. */
  readonly via?: PeerVia;
}

/** Is this a person's own token, not one of their agents'? */
export const isPerson = (principal: Principal): boolean =>
  principal.agent === principal.login;

/** The workspace a socket upgrade opens (`/w/<workspace>/ws`). */
const SOCKET_PATH = /^\/w\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/ws\/?$/;
const isUpgrade = (request: Request): boolean =>
  (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";

const socketPurpose = (workspace: string, agent: string): string =>
  `ws:${workspace}:${agent}`;

/** A ticket for one socket: bound to one workspace and to the agent of the token that asked. */
export const issueSocketTicket = (
  env: Env,
  principal: Principal,
  workspace: string,
) =>
  authStore(env).tickets.issue(socketPurpose(workspace, principal.agent), {
    login: principal.login,
    github_id: principal.github_id,
  });

/**
 * The principal a socket's ticket stands for, or null. A ticket that reaches a log opens one socket once, in the
 * workspace it was made for.
 */
async function socketPrincipal(
  env: Env,
  github: GithubSettings,
  url: URL,
): Promise<Principal | null> {
  const ticket = url.searchParams.get("ticket") ?? "";
  const workspace = SOCKET_PATH.exec(url.pathname)?.[1];
  if (!workspace || !TICKET_SHAPE.test(ticket)) return null;
  const { people, tickets } = authStore(env);
  const taken = await tickets.takeUnder(ticket, socketPurpose(workspace, ""));
  if (!taken) return null;
  const { rest: agent, login, github_id } = taken;
  if (gated(github)) {
    const person = await people.byId(github_id);
    if (!person) return null;
    await assertAccess(env, github, person);
  }
  return { login, github_id, agent, token_id: null };
}

/** Throws the refusal of a person who no longer passes the gates. */
async function assertAccess(
  env: Env,
  github: GithubSettings,
  who: Parameters<typeof accessStillOk>[2],
): Promise<void> {
  const access = await accessStillOk(env, github, who);
  if (!access.ok) throw new AuthError(403, "no_repo_access", access.detail);
}

/**
 * The principal behind a request, or null (always null in open mode, which has none). Throws an AuthError for a person
 * who no longer passes the gates.
 *
 * A bearer token is read from the `authorization` header and nowhere else: a URL lands in logs, history and referrers, so
 * no long-lived token ever travels in one. A WebSocket client that cannot set headers asks for a ticket first
 * (`POST /auth/ws-ticket`) and puts that in the query.
 */
export async function authenticate(
  env: Env,
  request: Request,
  url: URL,
): Promise<Principal | null> {
  const token = bearer(request);
  const github = githubSettings(env);
  if (!token) {
    if (!isUpgrade(request) || !url.searchParams.has("ticket")) return null;
    assertGateUsable(github);
    return socketPrincipal(env, github, url);
  }
  assertGateUsable(github);
  const row = await authStore(env).tokens.verify(token);
  if (!row) return null;
  const principal: Principal = {
    login: row.login,
    github_id: row.github_id,
    agent: row.agent,
    token_id: row.id,
  };
  if (!row.guest) {
    await assertAccess(env, github, row);
    return principal;
  }
  // A guest's token is the gates' to ask NOTHING: every gate refused the person, and the setting that names them is what
  // admits them, read now. It opens the declared routes (src/board/guests.ts) and no other, so a route that calls
  // `authenticate` is closed to a guest unless its group is declared open to one.
  const access = await guestAccessFor(
    env,
    row.login,
    request.method,
    url.pathname,
  );
  if (!access.ok) throw new AuthError(403, access.code, access.detail);
  return {
    ...principal,
    guest: true,
    ...(access.via ? { via: access.via } : {}),
  };
}

/** The person behind a request, by their OWN token. `why` is what an agent's token is told. */
export async function requirePerson(
  env: Env,
  request: Request,
  url: URL,
  why: string,
): Promise<Principal> {
  const principal = await authenticate(env, request, url);
  if (!principal) throw new AuthError(401, "unauthorized", "sign in first");
  if (!isPerson(principal)) throw new AuthError(403, "person_only", why);
  return principal;
}
