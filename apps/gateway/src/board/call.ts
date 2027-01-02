// The Worker's calls to the boards' objects: a client's request passed on, and calls this server makes itself for a caller
// it has already authenticated. The board judges both alike, as the caller they are made as.
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import type { Principal } from "../auth/principal.ts";
import { publicOrigin } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { BOARD_BODY_MAX_BYTES, boundedBody } from "../shared/body.ts";
import { BOARD_NAME_PATTERN } from "../shared/gate.ts";
import { envelope } from "../shared/http.ts";
import { at, readJson } from "../shared/json.ts";
import {
  BOARD_HEADER,
  type BoardCaller,
  DROPPED_HEADERS,
  ORIGIN_HEADER,
  ORIGIN_PINNED_HEADER,
  splitAgent,
  stateCaller,
} from "./caller.ts";
import { teamRefusal } from "./teams.ts";

/** Asks one board as one caller: `path` is the protocol's own (`/messages`). */
export type AskBoard = (
  method: string,
  path: string,
  body?: object,
) => Promise<Response>;

/** The address of a call no client made: a Durable Object has none, and nothing reads it. */
const INTERNAL_ORIGIN = "http://board.internal";
const BOARD_NAME = new RegExp(`^${BOARD_NAME_PATTERN}$`);

/** The one list of the boards. */
export const registryOf = (env: Env) => env.BOARD_REGISTRY.getByName("boards");

/** Does this server run boards (their objects are bound)? */
export const boardsAvailable = (env: Env): boolean =>
  !!(env.BOARD && env.BOARD_REGISTRY);

/**
 * Boards known to be made. A board is never removed, so a yes stays a yes for as long as this isolate lives; a no is asked
 * again every time.
 */
const madeBoards = new Set<string>();

/**
 * The refusal of a board nobody made, or null. Only the registry says so: asking an object by a name nobody made would
 * bring an empty one into being, so a name is never handed to an object before the registry has it.
 */
async function refusalUnlessMade(
  env: Env,
  name: string,
): Promise<Response | null> {
  if (madeBoards.has(name)) return null;
  let made: boolean;
  try {
    made = await registryOf(env).has(name);
  } catch (e) {
    console.error(`[board] the list of boards did not answer: ${messageOf(e)}`);
    return envelope(
      503,
      "board_unavailable",
      "the list of boards did not answer",
    );
  }
  if (!made)
    return envelope(404, "no_board", `there is no board named ${name} here`);
  madeBoards.add(name);
  return null;
}

/** An address of this machine: a gateway with no configured origin is a run on it, where the address changes with each run. */
const isLocal = (origin: string): boolean =>
  /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$|^localhost$/.test(
    URL.parse(origin)?.hostname ?? "",
  );

async function toBoard(
  env: Env,
  name: string,
  path: string,
  init: {
    method: string;
    headers: Headers;
    body?: BodyInit | null;
    signal?: AbortSignal;
  },
  origin: string | null = null,
): Promise<Response> {
  const refused = await refusalUnlessMade(env, name);
  if (refused) return refused;
  init.headers.set(BOARD_HEADER, name);
  if (origin) {
    init.headers.set(ORIGIN_HEADER, origin);
    // The board follows a configured origin, and one of this machine; any other was chosen by whoever sent the request.
    if (env.GATEWAY_PUBLIC_ORIGIN || isLocal(origin))
      init.headers.set(ORIGIN_PINNED_HEADER, "1");
  }
  return env.BOARD.getByName(name).fetch(
    `${origin ?? INTERNAL_ORIGIN}${path}`,
    init,
  );
}

/** Passes a client's request on to a board, as `caller` (null for nobody). */
export async function forwardToBoard(
  env: Env,
  request: Request,
  url: URL,
  caller: BoardCaller | null,
  board: string,
): Promise<Response> {
  // Bounded first, because the board takes whatever it is sent (it limits a message, not the bytes that carry it).
  const bounded = await boundedBody(request, BOARD_BODY_MAX_BYTES);
  if (!bounded) return tooLarge();
  const inner = new URL(url);
  inner.searchParams.delete("token");
  const headers = new Headers(bounded.headers);
  for (const name of DROPPED_HEADERS) headers.delete(name);
  if (caller) stateCaller(headers, caller);
  const { method, signal } = bounded;
  return toBoard(
    env,
    board,
    `${inner.pathname}${inner.search}`,
    {
      method,
      headers,
      signal,
      ...(method === "GET" || method === "HEAD" ? {} : { body: bounded.body }),
    },
    publicOrigin(env, url),
  );
}

const tooLarge = (): Response =>
  envelope(
    413,
    "too_large",
    `a request to a board is at most ${BOARD_BODY_MAX_BYTES} bytes`,
  );

/**
 * A call to one board made by THIS SERVER for a caller it has already authenticated: the announcement of a run they
 * started, a hook they made, a summary. No public origin is stated: what it asks never depends on one.
 */
export async function callBoard(
  env: Env,
  caller: BoardCaller,
  board: string,
  method: string,
  path: string,
  body?: object,
): Promise<Response> {
  // A board tied to a GitHub team is closed to everyone outside it, for this server's own calls too. A person of
  // another HQ is admitted by the share of the channel, not by a team of this gateway's.
  const closed = caller.via
    ? null
    : await teamRefusal(env, board, caller.login);
  if (closed) return closed;
  const headers = new Headers(
    body ? { "content-type": "application/json" } : {},
  );
  stateCaller(headers, caller);
  return toBoard(env, board, `/b/${board}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** A workspace's board: the board of the same name, in lower case, or null when the name is not a board's. */
function boardOfWorkspace(workspace: string): string | null {
  const name = workspace.toLowerCase();
  return BOARD_NAME.test(name) ? name : null;
}

/** The workspace's board as this person, or as an agent of theirs; null when there is none to ask. */
export function askBoardAs(
  env: Env,
  caller: BoardCaller,
  workspace: string,
): AskBoard | null {
  const board = boardOfWorkspace(workspace);
  return board && boardsAvailable(env)
    ? (method, path, body) => callBoard(env, caller, board, method, path, body)
    : null;
}

/** May the one `ask` asks as post in this channel? `missing`: there is no such board. */
export async function postingIn(
  ask: AskBoard,
  channel: string,
): Promise<"allowed" | "refused" | "missing"> {
  const response = await ask(
    "GET",
    `/grants/explain?channel=${encodeURIComponent(channel)}`,
  );
  if (response.ok) {
    const can = at(await readJson(response), "can");
    return Array.isArray(can) && can.includes("post") ? "allowed" : "refused";
  }
  await response.body?.cancel();
  return response.status === 404 ? "missing" : "refused";
}

/**
 * What is wrong with the list of boards, or null. `/healthz` is green only when it answers: a server whose boards are down
 * answers every `/b` call with an error, so it must not look healthy. A server that binds no boards is not asked.
 */
export async function boardsProblem(
  env: Env,
  url: URL,
): Promise<string | null> {
  if (!boardsAvailable(env)) return null;
  try {
    await registryOf(env).settle(publicOrigin(env, url));
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * What a signed-in caller may do in a workspace, decided by the board of the same name. A MEMBER is a caller the board lets
 * read (to read the workspace) or post (to write to it) somewhere.
 *
 *   open         nothing decides: no board of that name, or a server that runs none
 *   unavailable  the board cannot say, so the caller is refused: a decision that cannot be made is not a yes
 *   judged       `wide` is read on the whole board (the pattern `*`), as against some channels only. The workspace's feeds
 *                (activity, overview, events, the socket) carry the text of every channel, so they are for a caller who may
 *                read them all
 */
export type WorkspaceAccess =
  | { readonly state: "open" | "unavailable" }
  | {
      readonly state: "judged";
      readonly read: boolean;
      readonly post: boolean;
      readonly wide: boolean;
    };

export async function workspaceAccess(
  env: Env,
  principal: Principal,
  workspace: string,
): Promise<WorkspaceAccess> {
  const ask = askBoardAs(env, splitAgent(principal.agent), workspace);
  if (!ask) return { state: "open" };
  const response = await ask("GET", "/me").catch(() => null);
  if (!response || response.status >= 500) return { state: "unavailable" };
  const body = await readJson(response);
  if (response.status === 404 && at(body, "error", "code") === "no_board")
    return { state: "open" };
  if (!response.ok)
    return { state: "judged", read: false, post: false, wide: false };
  const can = at(body, "can");
  const grants = isObject(can) ? can : {};
  const allows = (permission: string): boolean =>
    Object.values(grants).some(
      (granted) => Array.isArray(granted) && granted.includes(permission),
    );
  return {
    state: "judged",
    read: allows("read"),
    post: allows("post"),
    wide: Array.isArray(grants["*"]) && grants["*"].includes("read"),
  };
}
