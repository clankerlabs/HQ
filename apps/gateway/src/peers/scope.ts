// Everything a peer may call, in ONE table (the manner of `GUEST_ROUTES`, src/board/guests.ts).
//
// A peer's token reaches `/peers/v1/...` and nothing else: it is a different scheme (`Authorization: Peer`) that
// `authenticate` does not know, so it opens no other route of this server. Inside `/peers/v1/` a path no entry
// declares is refused (403 `peer_scope`), so a route added later is closed to peers until someone decides what it
// takes. Each entry names the `act` its token must carry and the claims it needs, so a token made for one thing
// (a read) is not taken for another (a membership answer).
import { hasControls } from "../shared/text.ts";
import { canonicalPath } from "../shared/http.ts";
import type { Act, RequestClaims } from "./token.ts";

interface PeerRoute {
  readonly group: "hello" | "membership" | "summary" | "board";
  readonly act: Act;
  readonly needs: readonly (keyof RequestClaims)[];
  /** The claim `board` must name the board the path names. */
  readonly board?: true;
  readonly match: (method: string, path: string) => boolean;
}

/** The stable code of a refusal: this peer's token reaches the declared routes and this is not one of them. */
export const PEER_SCOPE = "peer_scope";

const BOARD_PATH = /^\/peers\/v1\/b\/([a-z0-9][a-z0-9-]{0,62})(\/.*)?$/;
/** The methods that change a board: their token's `jti` is remembered so a replayed one is refused. */
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const READS = new Set(["GET", "HEAD"]);

/**
 * Every route a peer reaches. `act` is what the token is for; `needs` the claims that must be there. The FIRST entry that matches decides.
 */
export const PEER_ROUTES: readonly PeerRoute[] = [
  {
    group: "hello",
    act: "call",
    needs: [],
    match: (m, p) => READS.has(m) && p === "/peers/v1/hello",
  },
  {
    group: "membership",
    act: "membership",
    needs: [],
    match: (m, p) => m === "POST" && p === "/peers/v1/membership",
  },
  {
    group: "summary",
    act: "call",
    needs: ["sub", "team"],
    match: (m, p) => READS.has(m) && p === "/peers/v1/summary",
  },
  // A peer's person on one board of this gateway: the board's own protocol, under the ceiling the entry gives. The
  // board's own extension routes (`/x/...`: frontends and the like) are this server's, not the protocol's: no peer.
  {
    group: "board",
    act: "call",
    needs: ["sub", "team", "board"],
    board: true,
    match: (m, p) => {
      const b = BOARD_PATH.exec(p);
      return (
        !!b && !/^\/x(\/|$)/.test(b[2] ?? "") && (READS.has(m) || WRITES.has(m))
      );
    },
  },
];

/** Is this path one that could be read as another once decoded or normalised? Such a path is refused, not guessed at. */
function ambiguous(pathname: string): boolean {
  if (pathname.includes("\\") || hasControls(pathname)) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  return (
    decoded.split("/").some((s) => s === "." || s === "..") ||
    /%2f|%5c|%2e/i.test(pathname) ||
    pathname.split("/").some((s) => s === "." || s === "..")
  );
}

/** What a peer's token may do at a method and a path. */
export type PeerDecision =
  | {
      readonly declared: true;
      readonly group: PeerRoute["group"];
      readonly act: Act;
      readonly needs: PeerRoute["needs"];
      readonly board: string | null;
      readonly write: boolean;
      readonly path: string;
    }
  /** Refused: no entry declares the path, or it could be read as another. */
  | { readonly declared: false; readonly group: "undeclared" | "ambiguous" };

export function peerDecision(method: string, pathname: string): PeerDecision {
  const m = method.toUpperCase();
  if (ambiguous(pathname)) return { declared: false, group: "ambiguous" };
  const path = canonicalPath(pathname);
  const entry = PEER_ROUTES.find((r) => r.match(m, path));
  if (!entry) return { declared: false, group: "undeclared" };
  return {
    declared: true,
    group: entry.group,
    act: entry.act,
    needs: entry.needs,
    board: entry.board ? (BOARD_PATH.exec(path)?.[1] ?? null) : null,
    write: WRITES.has(m),
    path,
  };
}

/** The part of a board path after `/peers/v1/b/<board>`: the board protocol's own path. */
export const boardRest = (path: string): string =>
  BOARD_PATH.exec(path)?.[2] ?? "";
