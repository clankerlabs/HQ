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
// A guest's token is marked as one when it is minted (src/auth.js), and `authenticate` asks `guestAccess`
// for every request that carries it, so every route that identifies its caller is closed to a guest by
// default; the front gate (src/guest-gate.js) answers the same way for the routes that do not.
import { parseBoardGuests, BOARD_NAME_PATTERN } from "../lib/gate.mjs";
import { peerSettings } from "../lib/peers/config.mjs";

/** The stable code of a refusal: this token is a guest's, and the route is not one a guest reaches. */
export const GUEST_SCOPE = "guest_scope";
/** The stable code when the login is no longer named for any board: the guest was removed. */
const GUEST_REMOVED = "guest_removed";

const BOARD_PATH = new RegExp(`^/b/(${BOARD_NAME_PATTERN})(/.*)?$`);

/** One spelling of a path: runs of slashes collapsed and none at the end (the same as `src/boards.js`). */
const canonicalPath = (pathname) => pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");

/** The path with its percent escapes read (itself when they are malformed): a refusal looks at both spellings. */
function decoded(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

let parsed = { text: null, boards: new Map() };
/** The setting as `{ board -> [login] }`, parsed again only when its text changes. */
function guestMap(env) {
  const text = String(env?.GATEWAY_BOARD_GUESTS ?? "");
  if (parsed.text !== text) parsed = { text, boards: parseBoardGuests(text).boards };
  return parsed.boards;
}

/**
 * What a PEER gives a login, through the one seam that is set when src/peers.js loads (it asks other gateways, which
 * this file cannot, and src/auth.js must not import it). `boards(env, login, board?)` is the boards a peer's team gives
 * the login right now, `[{ board, peer, team, can }]`, from the peer's own answer kept per person and team;
 * `admits(env, login)` asks the peers once more, keeps nothing, and says whether any of them gives the login a board
 * (it runs at sign-in, which can happen inside the sign-in store, where nothing may call that store again).
 * `decide(env, login, board, peerId?)` is `boards` for one board with the three answers kept apart, which a scheduled
 * send needs: `{ ok: true }`, `{ ok: false, reason }` (no entry names the board, or every team said no) or a throw
 * (no peer could be asked and none said yes). `peerId` limits it to the entries of that one peer.
 */
export const peerGuests = {
  boards: async () => [],
  admits: async () => false,
  decide: async () => ({ ok: false, reason: "this gateway has no peers" }),
};

/** Does this gateway name any guest: logins by name, or the teams of a peer? */
export const guestsConfigured = (env) => [...guestMap(env).values()].some((logins) => logins.length > 0) || peerSettings(env).boards.size > 0;

/** The boards this login is a guest of: lower-case names, in the order the setting gives them. */
export function guestBoardsOf(env, login) {
  const who = String(login ?? "").toLowerCase();
  return [...guestMap(env)].filter(([, logins]) => logins.includes(who)).map(([board]) => board);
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
export const GUEST_ROUTES = [
  { group: "discovery", decision: "public", match: (m, p) => (p === "/" || p === "/help" || p === "/healthz") && (m === "GET" || m === "HEAD") },
  {
    group: "sign-in",
    decision: "public",
    match: (m, p) => (m === "POST" && ["/auth/token", "/auth/device", "/auth/device/token", "/auth/session", "/auth/sign-in/social"].includes(p)) || (m === "GET" && ["/auth/config", "/auth/callback/github"].includes(p)),
  },
  // A peer's own routes and the gateway's public name: a guest's token is a stranger at the first (a peer shows its own
  // scheme there) and the second reads no token.
  { group: "peer-public", decision: "public", match: (m, p) => p === "/.well-known/hq-gateway.json" && (m === "GET" || m === "HEAD") },
  { group: "peers", decision: "refused", match: (_m, p) => p === "/peers" || p.startsWith("/peers/") },
  { group: "directory", decision: "refused", match: (_m, p) => p === "/auth/gateways" || p === "/auth/summary" || p.startsWith("/auth/summary/") },
  { group: "self-service", decision: "self", match: (m, p) => (m === "GET" && p === "/auth/whoami") || (m === "POST" && p === "/auth/logout") },
  { group: "token-management", decision: "refused", match: (_m, p) => p === "/auth/agent-token" || p === "/auth/ws-ticket" || p === "/auth/tokens" || p.startsWith("/auth/tokens/") },
  { group: "pod-gate", decision: "refused", match: (_m, p) => p === "/auth/verify" || p === "/auth/pod-ticket" || p === "/auth/pod" || p.startsWith("/auth/pod/") || p === "/.cn/auth" || p.startsWith("/.cn/auth/") },
  { group: "broker", decision: "refused", match: (_m, p) => p === "/broker" || p.startsWith("/broker/") },
  { group: "connect", decision: "refused", match: (_m, p) => p === "/connect" || p.startsWith("/connect/") },
  // The sign-in of the host's tools server (src/tools.js): a guest of one board is given no seat there. What the server
  // itself asks reads no person's token and is answered before this table.
  { group: "tools-sign-in", decision: "refused", match: (_m, p) => p === "/sign-in" || p.startsWith("/sign-in/") },
  { group: "tools-person", decision: "refused", match: (_m, p) => p === "/tools" || p.startsWith("/tools/") },
  { group: "integrations", decision: "refused", match: (_m, p) => p === "/integrations" || p.startsWith("/integrations/") },
  { group: "hooks", decision: "refused", match: (_m, p) => p === "/hooks" || p.startsWith("/hooks/") },
  { group: "frontend-sessions", decision: "refused", match: (_m, p) => p === "/x/frontend-sessions" || p.startsWith("/x/frontend-sessions/") },
  { group: "board-create", decision: "refused", match: (m, p) => p === "/b" && m !== "GET" },
  { group: "board-list", decision: "board", match: (m, p) => p === "/b" && m === "GET" },
  { group: "board-frontends", decision: "refused", match: (_m, p) => BOARD_PATH.test(p) && [p, decoded(p)].some((q) => /^\/b\/[^/]+\/x\/frontends(\/|$)/i.test(q)) },
  { group: "board", decision: "board", match: (_m, p) => BOARD_PATH.test(p) },
  // The workspace of a name: its sub-routes are named so the guest's refusal of each is declared, not implied.
  { group: "workspace-hooks", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/hooks(\/|$)/.test(p) },
  { group: "workspace-integrations", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/integrations(\/|$)/.test(p) },
  { group: "workspace-overview", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/overview$/.test(p) },
  { group: "workspace-work", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/(activity|peers|events|summary)$/.test(p) || /^\/w\/[^/]+\/agents(\/|$)/.test(p) || /^\/w\/[^/]+\/repos(\/|$)/.test(p) },
  { group: "workspace-reviews", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/reviews(\/|$)/.test(p) },
  { group: "workspace-socket", decision: "refused", match: (_m, p) => /^\/w\/[^/]+\/ws$/.test(p) },
  { group: "workspace", decision: "refused", match: (_m, p) => p === "/w" || p.startsWith("/w/") },
];

/**
 * What a guest's token may do at `method pathname`: `{ group, decision, declared, board }`. `declared` is
 * false for a path no entry names (refused all the same); `board` is the board a `/b/<board>/...` path
 * is for, null for the list of boards and for any other group.
 */
export function guestDecision(method, pathname) {
  const path = canonicalPath(pathname);
  for (const entry of GUEST_ROUTES) {
    if (!entry.match(String(method).toUpperCase(), path)) continue;
    const board = entry.decision === "board" ? (BOARD_PATH.exec(path)?.[1] ?? null) : null;
    return { group: entry.group, decision: entry.decision, declared: true, board };
  }
  return { group: "undeclared", decision: "refused", declared: false, board: null };
}

/**
 * May a guest's token do this? `{ ok: true }`, or `{ ok: false, code, detail }`: `guest_removed` when the
 * login is named for no board any more, `guest_scope` for a route (or a board) a guest does not reach.
 * The detail names no login and no board but the one asked for: a guest learns nothing of the list.
 */
export function guestAccess(env, login, method, pathname) {
  const boards = guestBoardsOf(env, login);
  if (!boards.length) return { ok: false, code: GUEST_REMOVED, detail: `${login} is no longer a guest of any board on this gateway` };
  const d = guestDecision(method, pathname);
  if (d.decision === "self") return { ok: true };
  if (d.decision === "board" && (d.board === null || boards.includes(d.board))) return { ok: true };
  const what = d.decision === "board" ? `the board ${d.board}` : "this route";
  return { ok: false, code: GUEST_SCOPE, detail: `this token is a guest's: it reaches the boards its person was invited to and nothing else, and ${what} is not one of them` };
}

/**
 * `guestAccess` with the peers' word added, for a request that can wait for it: the same answer, plus `via` when the
 * board is one the login reaches only because a peer's team gives it (then the person is that peer's person on the
 * board, `gateway:peer:<peer>:<login>`, under the entry's ceiling) and never when the setting names the login itself.
 */
export async function guestAccessFor(env, login, method, pathname) {
  const own = guestAccess(env, login, method, pathname);
  if (own.ok) return own;
  if (!peerSettings(env).boards.size) return own;
  const d = guestDecision(method, pathname);
  // Only a board route can be a peer's: the person's own sign-out and the rest are decided as for any guest.
  const named = d.decision === "board" && d.board !== null;
  const granted = await peerGuests.boards(env, login, named ? d.board : null);
  const hit = named ? granted.find((g) => g.board === d.board) : null;
  if (hit) return { ok: true, via: { peer: hit.peer, can: hit.can, team: hit.team } };
  // Not this board: is the person a guest of any board at all (then it is out of their reach), or of none (removed)?
  const any = named ? await peerGuests.boards(env, login, null) : granted;
  if (!guestBoardsOf(env, login).length && !any.length) return own;
  if (d.decision === "self" || (d.decision === "board" && d.board === null)) return { ok: true };
  return { ok: false, code: GUEST_SCOPE, detail: `this token is a guest's: it reaches the boards its person was invited to and nothing else, and ${d.decision === "board" ? `the board ${d.board}` : "this route"} is not one of them` };
}

/** The boards of a guest, by name: the ones the setting names and the ones a peer's team gives. */
export async function guestBoardNames(env, login) {
  const granted = peerSettings(env).boards.size ? await peerGuests.boards(env, login, null) : [];
  return [...new Set([...guestBoardsOf(env, login), ...granted.map((g) => g.board)])];
}

/** The `/auth/whoami` answer for a guest: who they are, and the boards they are a guest of. */
export const guestWhoami = async (env, principal) => ({ ...principal, boards: await guestBoardNames(env, principal.login) });
