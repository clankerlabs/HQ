// Guests of a board (GATEWAY_BOARD_GUESTS, `board=login[,login...];...`).
//
// A guest is a GitHub login that none of the gateway's gates admits (its organisations, its user list, its
// repository gate) and that the operator named for ONE board, so that a person of another team can use the
// board two teams share. This file is the whole rule, in one place and nowhere else:
//
//   * who is a guest of which board: read from the setting on every request (`guestBoardsOf`). Nothing is
//     cached and nothing is stored, so taking a login out of the setting ends its access at the next request
//     after the gateway runs with the new setting.
//   * what a guest's token may reach: a DECLARED decision for every route group (`GUEST_ROUTES`). A path no
//     entry declares is refused, so a route added later is out of a guest's reach until someone decides.
//
// A guest's token is marked as one when it is minted (src/auth/tokens.ts), and `authenticate` asks `guestAccessFor`
// for every request that carries it, so every route that identifies its caller is closed to a guest by
// default; the front gate (src/board/guest-gate.ts) answers the same way for the routes that do not.
import type { Env, Settings } from "../shared/env.ts";
import { peerSettings } from "../peers/config.ts";
import { peerBoards } from "../peers/membership.ts";
import { BOARD_NAME_PATTERN, parseBoardGuests } from "../shared/gate.ts";
import { canonicalPath } from "../shared/http.ts";

/** The stable code of a refusal: this token is a guest's, and the route is not one a guest reaches. */
export const GUEST_SCOPE = "guest_scope";
/** The stable code when the login is no longer named for any board: the guest was removed. */
const GUEST_REMOVED = "guest_removed";

const BOARD_PATH = new RegExp(`^/b/(${BOARD_NAME_PATTERN})(/.*)?$`);

/** The path with its percent escapes read (itself when they are malformed): a refusal looks at both spellings. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

let parsed: {
  text: string;
  boards: ReadonlyMap<string, readonly string[]>;
} | null = null;
/** The setting as board -> logins, parsed again only when its text changes. */
function guestMap(env: Settings): ReadonlyMap<string, readonly string[]> {
  const text = env.GATEWAY_BOARD_GUESTS ?? "";
  if (parsed?.text !== text)
    parsed = { text, boards: parseBoardGuests(text).boards };
  return parsed.boards;
}

/** Does this gateway name any guest: logins by name, or the teams of a peer? */
export const guestsConfigured = (env: Settings): boolean =>
  [...guestMap(env).values()].some((logins) => logins.length > 0) ||
  peerSettings(env).boards.size > 0;

/** The boards this login is a guest of: lower-case names, in the order the setting gives them. */
export function guestBoardsOf(env: Settings, login: string): string[] {
  const who = login.toLowerCase();
  return [...guestMap(env)]
    .filter(([, logins]) => logins.includes(who))
    .map(([board]) => board);
}

type GuestRule = "refused" | "public" | "self" | "board";
interface GuestRoute {
  readonly group: string;
  readonly decision: GuestRule;
  readonly match: (method: string, path: string) => boolean;
}

/**
 * Every route group of this server, and what a guest's token may do there. `decision` is one of:
 *
 *   refused  403 `guest_scope`, whatever the person may be elsewhere
 *   public   the route reads no token: a guest's token is a stranger's there
 *   self     the token's own sign-in (who am I, sign out)
 *   board    the boards the person is a guest of, as far as each board's own grants let them
 *
 * `match(method, path)` gets the path in its one spelling. The FIRST entry that matches decides.
 */
export const GUEST_ROUTES: readonly GuestRoute[] = [
  {
    group: "discovery",
    decision: "public",
    match: (m, p) =>
      (p === "/" || p === "/help" || p === "/healthz") &&
      (m === "GET" || m === "HEAD"),
  },
  {
    group: "sign-in",
    decision: "public",
    match: (m, p) =>
      (m === "POST" &&
        [
          "/auth/token",
          "/auth/device",
          "/auth/device/token",
          "/auth/session",
          "/auth/sign-in/social",
        ].includes(p)) ||
      (m === "GET" && ["/auth/config", "/auth/callback/github"].includes(p)),
  },
  // A peer's own routes and the gateway's public name: a guest's token is a stranger at the first (a peer shows its own
  // scheme there) and the second reads no token.
  {
    group: "peer-public",
    decision: "public",
    match: (m, p) =>
      p === "/.well-known/hq-gateway.json" && (m === "GET" || m === "HEAD"),
  },
  {
    group: "peers",
    decision: "refused",
    match: (_m, p) => p === "/peers" || p.startsWith("/peers/"),
  },
  {
    group: "directory",
    decision: "refused",
    match: (_m, p) =>
      p === "/auth/gateways" ||
      p === "/auth/summary" ||
      p.startsWith("/auth/summary/"),
  },
  {
    group: "self-service",
    decision: "self",
    match: (m, p) =>
      (m === "GET" && p === "/auth/whoami") ||
      (m === "POST" && p === "/auth/logout"),
  },
  {
    group: "token-management",
    decision: "refused",
    match: (_m, p) =>
      p === "/auth/agent-token" ||
      p === "/auth/ws-ticket" ||
      p === "/auth/tokens" ||
      p.startsWith("/auth/tokens/"),
  },
  {
    group: "pod-gate",
    decision: "refused",
    match: (_m, p) =>
      p === "/auth/verify" ||
      p === "/auth/pod-ticket" ||
      p === "/auth/pod" ||
      p.startsWith("/auth/pod/") ||
      p === "/.cn/auth" ||
      p.startsWith("/.cn/auth/"),
  },
  {
    group: "broker",
    decision: "refused",
    match: (_m, p) => p === "/broker" || p.startsWith("/broker/"),
  },
  {
    group: "connect",
    decision: "refused",
    match: (_m, p) => p === "/connect" || p.startsWith("/connect/"),
  },
  // The sign-in of the host's tools server (src/tools/sign-in.ts): a guest of one board is given no seat there. What the server
  // itself asks reads no person's token and is answered before this table.
  {
    group: "tools-sign-in",
    decision: "refused",
    match: (_m, p) => p === "/sign-in" || p.startsWith("/sign-in/"),
  },
  {
    group: "tools-person",
    decision: "refused",
    match: (_m, p) => p === "/tools" || p.startsWith("/tools/"),
  },
  {
    group: "integrations",
    decision: "refused",
    match: (_m, p) => p === "/integrations" || p.startsWith("/integrations/"),
  },
  {
    group: "hooks",
    decision: "refused",
    match: (_m, p) => p === "/hooks" || p.startsWith("/hooks/"),
  },
  {
    group: "frontend-sessions",
    decision: "refused",
    match: (_m, p) =>
      p === "/x/frontend-sessions" || p.startsWith("/x/frontend-sessions/"),
  },
  {
    group: "board-create",
    decision: "refused",
    match: (m, p) => p === "/b" && m !== "GET",
  },
  {
    group: "board-list",
    decision: "board",
    match: (m, p) => p === "/b" && m === "GET",
  },
  {
    group: "board-frontends",
    decision: "refused",
    match: (_m, p) =>
      BOARD_PATH.test(p) &&
      [p, decoded(p)].some((q) => /^\/b\/[^/]+\/x\/frontends(\/|$)/i.test(q)),
  },
  { group: "board", decision: "board", match: (_m, p) => BOARD_PATH.test(p) },
  // The workspace of a name: its sub-routes are named so the guest's refusal of each is declared, not implied.
  {
    group: "workspace-hooks",
    decision: "refused",
    match: (_m, p) => /^\/w\/[^/]+\/hooks(\/|$)/.test(p),
  },
  {
    group: "workspace-integrations",
    decision: "refused",
    match: (_m, p) => /^\/w\/[^/]+\/integrations(\/|$)/.test(p),
  },
  {
    group: "workspace-overview",
    decision: "refused",
    match: (_m, p) => /^\/w\/[^/]+\/overview$/.test(p),
  },
  {
    group: "workspace-work",
    decision: "refused",
    match: (_m, p) =>
      /^\/w\/[^/]+\/(activity|peers|events|summary)$/.test(p) ||
      /^\/w\/[^/]+\/agents(\/|$)/.test(p) ||
      /^\/w\/[^/]+\/repos(\/|$)/.test(p),
  },
  {
    group: "workspace-reviews",
    decision: "refused",
    match: (_m, p) => /^\/w\/[^/]+\/reviews(\/|$)/.test(p),
  },
  {
    group: "workspace-socket",
    decision: "refused",
    match: (_m, p) => /^\/w\/[^/]+\/ws$/.test(p),
  },
  {
    group: "workspace",
    decision: "refused",
    match: (_m, p) => p === "/w" || p.startsWith("/w/"),
  },
];

export interface GuestDecision {
  readonly group: string;
  readonly decision: GuestRule;
  /** False for a path no entry names (refused all the same). */
  readonly declared: boolean;
  /** The board a `/b/<board>/...` path is for; null for the list of boards and for any other group. */
  readonly board: string | null;
}

/** What a guest's token may do at a method and a path. */
export function guestDecision(method: string, pathname: string): GuestDecision {
  const path = canonicalPath(pathname);
  for (const entry of GUEST_ROUTES) {
    if (!entry.match(method.toUpperCase(), path)) continue;
    const board =
      entry.decision === "board" ? (BOARD_PATH.exec(path)?.[1] ?? null) : null;
    return {
      group: entry.group,
      decision: entry.decision,
      declared: true,
      board,
    };
  }
  return {
    group: "undeclared",
    decision: "refused",
    declared: false,
    board: null,
  };
}

/** The peer whose team gives a person a board, and the most they may do there. */
export interface PeerVia {
  readonly peer: string;
  readonly team: string;
  readonly can: string;
}
export type GuestAccess =
  | { readonly ok: true; readonly via?: PeerVia }
  | { readonly ok: false; readonly code: string; readonly detail: string };

const outOfScope = (what: string): GuestAccess => ({
  ok: false,
  code: GUEST_SCOPE,
  detail: `this token is a guest's: it reaches the boards its person was invited to and nothing else, and ${what} is not one of them`,
});
const whatOf = (decision: GuestDecision): string =>
  decision.board === null ? "this route" : `the board ${decision.board}`;

/**
 * May a guest's token do this, by the setting alone? A refusal is `guest_removed` when the
 * login is named for no board any more, `guest_scope` for a route (or a board) a guest does not reach.
 * The detail names no login and no board but the one asked for: a guest learns nothing of the list.
 */
export function guestAccess(
  env: Settings,
  login: string,
  method: string,
  pathname: string,
): GuestAccess {
  const boards = guestBoardsOf(env, login);
  if (!boards.length)
    return {
      ok: false,
      code: GUEST_REMOVED,
      detail: `${login} is no longer a guest of any board on this gateway`,
    };
  const decision = guestDecision(method, pathname);
  if (decision.decision === "self") return { ok: true };
  if (
    decision.decision === "board" &&
    (decision.board === null || boards.includes(decision.board))
  )
    return { ok: true };
  return outOfScope(whatOf(decision));
}

/**
 * `guestAccess` with the peers' word added, for a request that can wait for it: the same answer, plus `via` when the
 * board is one the login reaches only because a peer's team gives it (then the person is that peer's person on the
 * board, `gateway:peer:<peer>:<login>`, under the entry's ceiling) and never when the setting names the login itself.
 */
export async function guestAccessFor(
  env: Env,
  login: string,
  method: string,
  pathname: string,
): Promise<GuestAccess> {
  const own = guestAccess(env, login, method, pathname);
  if (own.ok) return own;
  if (!peerSettings(env).boards.size) return own;
  const decision = guestDecision(method, pathname);
  // Only a board route can be a peer's: the person's own sign-out and the rest are decided as for any guest.
  const [given] =
    decision.board === null ? [] : await peerBoards(env, login, decision.board);
  if (given)
    return {
      ok: true,
      via: { peer: given.peer, team: given.team, can: given.can },
    };
  // Not this board: is the person a guest of any board at all (then it is out of their reach), or of none (removed)?
  if (
    !guestBoardsOf(env, login).length &&
    !(await peerBoards(env, login)).length
  )
    return own;
  return decision.decision === "self" ||
    (decision.decision === "board" && decision.board === null)
    ? { ok: true }
    : outOfScope(whatOf(decision));
}

/** The boards of a guest, by name: the ones the setting names and the ones a peer's team gives. */
export async function guestBoardNames(
  env: Env,
  login: string,
): Promise<string[]> {
  const given = peerSettings(env).boards.size
    ? await peerBoards(env, login)
    : [];
  return [
    ...new Set([...guestBoardsOf(env, login), ...given.map((g) => g.board)]),
  ];
}
