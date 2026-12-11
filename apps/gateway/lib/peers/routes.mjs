// Everything a peer may call, in ONE table (the manner of `GUEST_ROUTES`, src/board-guests.js).
//
// A peer's token reaches `/peers/v1/...` and nothing else: it is a different scheme (`Authorization: Peer`) that
// `authenticate` does not know, so it opens no other route of this server. Inside `/peers/v1/` a path no entry
// declares is refused (403 `peer_scope`), so a route added later is closed to peers until someone decides what it
// takes. Each entry names the `act` its token must carry and the claims it needs, so a token made for one thing
// (a read) is not taken for another (a membership answer).
//
// Import-free, like the rest of lib/peers.

/** The stable code of a refusal: this peer's token reaches the declared routes and this is not one of them. */
export const PEER_SCOPE = "peer_scope";

const BOARD_PATH = /^\/peers\/v1\/b\/([a-z0-9][a-z0-9-]{0,62})(\/.*)?$/;
/** The methods that change a board: their token's `jti` is remembered so a replayed one is refused. */
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const READS = new Set(["GET", "HEAD"]);

/**
 * Every route a peer reaches. `act` is what the token is for; `needs` the claims that must be there; `board` says the
 * claim `board` must name the board the path names. The FIRST entry that matches decides.
 */
export const PEER_ROUTES = Object.freeze([
  { group: "hello", act: "call", needs: [], match: (m, p) => READS.has(m) && p === "/peers/v1/hello" },
  { group: "membership", act: "membership", needs: [], match: (m, p) => m === "POST" && p === "/peers/v1/membership" },
  { group: "summary", act: "call", needs: ["sub", "team"], match: (m, p) => READS.has(m) && p === "/peers/v1/summary" },
  // A peer's person on one board of this gateway: the board's own protocol, under the ceiling the entry gives. The
  // board's own extension routes (`/x/...`: frontends and the like) are this server's, not the protocol's: no peer.
  {
    group: "board",
    act: "call",
    needs: ["sub", "team", "board"],
    board: true,
    match: (m, p) => {
      const b = BOARD_PATH.exec(p);
      return !!b && !/^\/x(\/|$)/.test(b[2] ?? "") && (READS.has(m) || WRITES.has(m));
    },
  },
]);

/** One spelling of a path: runs of slashes collapsed and none at the end. */
const canonical = (pathname) => pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");

/** Is this path one that could be read as another once decoded or normalised? Such a path is refused, not guessed at. */
function ambiguous(pathname) {
  if (/[\\\u0000-\u001f]/.test(pathname)) return true;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  return decoded.split("/").some((s) => s === "." || s === "..") || /%2f|%5c|%2e/i.test(pathname) || pathname.split("/").some((s) => s === "." || s === "..");
}

/**
 * What a peer's token may do at `method pathname`: `{ declared, group, act, needs, board, write, path }`. A path under
 * `/peers/v1/` that no entry matches is `declared: false` (refused all the same), and so is an ambiguous one.
 */
export function peerDecision(method, pathname) {
  const m = String(method).toUpperCase();
  if (ambiguous(pathname)) return { declared: false, group: "ambiguous", act: null, needs: [], board: null, write: false, path: pathname };
  const path = canonical(pathname);
  for (const entry of PEER_ROUTES) {
    if (!entry.match(m, path)) continue;
    return { declared: true, group: entry.group, act: entry.act, needs: entry.needs, board: entry.board ? BOARD_PATH.exec(path)[1] : null, write: WRITES.has(m), path };
  }
  return { declared: false, group: "undeclared", act: null, needs: [], board: null, write: false, path };
}

/** The part of a board path after `/peers/v1/b/<board>`: the board protocol's own path (`/` when none). */
export const boardRest = (path) => BOARD_PATH.exec(path)?.[2] ?? "";
