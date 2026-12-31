// What waits on a person on one board, in one line: for `GET /auth/summary` (their own boards) and for the peer that asks
// about them (`GET /peers/v1/summary`). The board answers as the caller, so one that lets them read nothing says nothing.
import { callBoard } from "../board/call.ts";
import type { BoardCaller } from "../board/caller.ts";
import type { Env } from "../shared/env.ts";
import { at, list, readJson } from "../shared/json.ts";

export interface BoardSummary {
  readonly name: string;
  /** The board's newest position, null when nothing was posted. */
  readonly newest?: string | null;
  readonly mentions?: number;
  readonly asks?: number;
  /** Why the board could not say. */
  readonly error?: string;
}

/** Null when the caller may read nothing of the board. */
export async function boardSummary(
  env: Env,
  caller: BoardCaller,
  board: string,
): Promise<BoardSummary | null> {
  const read = (path: string): Promise<Response> =>
    callBoard(env, caller, board, "GET", path);
  const [newest, mentions, asks] = await Promise.all([
    read("/events?last=1"),
    read("/threads?mentions=me&limit=30"),
    read("/events?last=100&label=ask"),
  ]);
  if (!newest.ok && !mentions.ok && !asks.ok)
    return [401, 403, 404].includes(newest.status)
      ? null
      : { name: board, error: `status ${newest.status}` };
  // `last` answers the feed's newest events oldest first, and its `cursor` is the feed's end: that is the newest position.
  const feed = await readJson(newest);
  const cursor = at(feed, "cursor");
  return {
    name: board,
    newest:
      typeof cursor === "string" && list(at(feed, "events")).length > 0
        ? cursor
        : null,
    mentions: list(at(await readJson(mentions), "threads")).length,
    asks: list(at(await readJson(asks), "events")).length,
  };
}
