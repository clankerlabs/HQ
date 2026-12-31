// Who calls a board, and how the Worker tells the board's object.
//
// A person is `gateway:user:<login>`. An agent (`<login>.<label>`) is its owner with the PROFILE `<label>`, the protocol's
// own notion of "an agent of this person", and the Worker forces it: an agent's token cannot write as its owner, or as
// another agent. A person of a PEER is `gateway:peer:<peer>:<login>`, an id of its own: a peer can never be a login of this
// gateway whatever it claims, and a grant that names a login here does not reach the peer's person of the same name.
//
// The object trusts the headers below because only this Worker holds the bindings that reach an object: a Durable Object
// has no network address, and a client's own copy of them is dropped before the call (`DROPPED_HEADERS`).
import { base64url, unbase64Text, utf8 } from "../shared/encoding.ts";
import { at, isObject, parseJson } from "../shared/json.ts";
import { LOGIN_RE } from "../shared/names.ts";

/** The verified caller: `{login, peer?}` as base64url JSON. */
export const CALLER_HEADER = "x-gateway-caller";
/** The board a call to a board's object is for. */
export const BOARD_HEADER = "x-gateway-board";
/**
 * The token a SCHEDULE is made with (`{id, exp}` as base64url JSON), on the one request that makes one: the object keeps it
 * beside the schedule, so a send can ask whether that token still stands.
 */
const TOKEN_HEADER = "x-gateway-token-ref";
/** The gateway's public origin: what a board's own URL is made of. */
export const ORIGIN_HEADER = "x-gateway-origin";
/** Set only when the origin stated is the one the operator configured, never one read from a request. */
export const ORIGIN_PINNED_HEADER = "x-gateway-origin-pinned";
/** The protocol's own: the profile a person writes as, and what a caller is narrowed to. */
export const PROFILE_HEADER = "x-board-profile";
export const CAN_HEADER = "x-board-can";

/**
 * What a client may never send through: its credentials (they stop at the Worker) and the Worker's own headers. The
 * protocol's two are not here: it lets a person write as a profile of theirs and narrow what they may do, and the board
 * takes the Worker's own statement over them when it makes one.
 */
export const DROPPED_HEADERS: readonly string[] = [
  "authorization",
  "cookie",
  "host",
  CALLER_HEADER,
  BOARD_HEADER,
  ORIGIN_HEADER,
  ORIGIN_PINNED_HEADER,
  TOKEN_HEADER,
  "x-gateway-principal",
];

const PEER_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const PROFILE_MAX = 32;

/** A token as a schedule remembers it. */
export interface TokenReference {
  readonly id: string;
  /** When it runs out (ms). */
  readonly exp: number;
}
/** Who a call to a board is made as. */
export interface BoardCaller {
  readonly login: string;
  /** The agent's name, or null for the person. */
  readonly label: string | null;
  /** A person of a peer gateway, under the ceiling its entry of `boardPeers` gives. */
  readonly via?: { readonly peer: string; readonly can: string };
  /** A sign-in through a board's own page (src/board/frontends.ts): the profile it writes as and its ceiling. */
  readonly frontend?: {
    readonly board: string;
    readonly can: string;
    readonly profile: string;
  };
  readonly tokenReference?: TokenReference;
}

/**
 * An agent's label as a profile name the protocol takes: letters, digits and dashes, starting with a letter, at most 32.
 * `code_review` is `code-review`, `2nd` is `a2nd`.
 */
export function profileOf(label: string): string {
  const name = label.replace(/[^A-Za-z0-9-]/g, "-");
  return (/^[A-Za-z]/.test(name) ? name : `a${name}`).slice(0, PROFILE_MAX);
}

/** `<login>` or `<login>.<label>`: a GitHub login holds no dot. */
export function splitAgent(agent: string): {
  login: string;
  label: string | null;
} {
  const dot = agent.indexOf(".");
  return dot < 0
    ? { login: agent, label: null }
    : { login: agent.slice(0, dot), label: agent.slice(dot + 1) };
}

export const principalId = (login: string, peer?: string): string =>
  peer
    ? `gateway:peer:${peer}:${login.toLowerCase()}`
    : `gateway:user:${login.toLowerCase()}`;

const encoded = (value: object): string =>
  base64url(utf8(JSON.stringify(value)));
function decoded(header: string | null): unknown {
  try {
    return header ? parseJson(unbase64Text(header)) : null;
  } catch {
    return null;
  }
}

/** States the caller, and the profile and the ceiling the Worker alone decides. */
export function stateCaller(headers: Headers, caller: BoardCaller): void {
  const { login, label, via, frontend, tokenReference } = caller;
  headers.set(
    CALLER_HEADER,
    encoded(via ? { login, peer: via.peer } : { login }),
  );
  if (label) headers.set(PROFILE_HEADER, profileOf(label));
  if (tokenReference) headers.set(TOKEN_HEADER, encoded(tokenReference));
  if (via) headers.set(CAN_HEADER, via.can);
  // A frontend never does more than its registration allows, and it writes as a PROFILE of the person (`web-<its host>`),
  // never as the person: what only the person may do (answering their agent's permission ask) stays theirs.
  if (frontend) {
    headers.set(CAN_HEADER, frontend.can);
    headers.set(PROFILE_HEADER, frontend.profile);
  }
}

/** The caller the Worker stated, or null. */
export function readCaller(
  headers: Headers,
): { login: string; peer?: string } | null {
  const value = decoded(headers.get(CALLER_HEADER));
  if (!isObject(value)) return null;
  const { login, peer } = value;
  if (typeof login !== "string" || !LOGIN_RE.test(login)) return null;
  if (peer === undefined) return { login: login.toLowerCase() };
  return typeof peer === "string" && PEER_RE.test(peer)
    ? { login: login.toLowerCase(), peer }
    : null;
}

export function readTokenReference(headers: Headers): TokenReference | null {
  const value = decoded(headers.get(TOKEN_HEADER));
  const id = at(value, "id");
  const exp = at(value, "exp");
  return typeof id === "string" &&
    typeof exp === "number" &&
    Number.isFinite(exp)
    ? { id, exp }
    : null;
}
