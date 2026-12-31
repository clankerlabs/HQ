// src/chat/board-phase.ts -- what stands between a person and a board, as ONE word. The session, the server's
// defaults, the list of boards, the board's own reads and its feed each say a part of it; the screens used
// to ask them one after the other, each in its own order. Plain TypeScript (board-phase.test.ts).
//
//   refused      signed in, and not let in (the session, or this board)
//   unreachable  it did not answer: Retry
//   unset        nothing is set up here yet
//   loading      the first reads are out
//   no_board     there is no board at all: make the first one
//   missing      the address names a board that is not there
//   ready        shown. From here a failing connection is a line in the channel, never a blank screen

export type BoardPhase =
  | "refused"
  | "unreachable"
  | "unset"
  | "loading"
  | "no_board"
  | "missing"
  | "ready";

export interface BoardFacts {
  /** The who-am-I that failed, when it did. */
  session: { denied: boolean } | null;
  /** The server's defaults: null until read; `workspace` is '' when none is set up. */
  config: { workspace: string; error: string | null } | null;
  /** The boards there are, or null until read. */
  boards: number | null;
  /** The board to show, and whether it is one of them. */
  board: string | null;
  known: boolean;
  /** Its channels have been read. */
  loaded: boolean;
  /** Its feed was refused for good, with this HTTP status. */
  fatal: { status: number | undefined } | null;
  /** A read of the boards or the channels failed. */
  failed: boolean;
}

export function boardPhase(f: BoardFacts): BoardPhase {
  if (f.session) return f.session.denied ? "refused" : "unreachable";
  if (!f.config) return "loading";
  if (!f.config.workspace) return f.config.error ? "unreachable" : "unset";
  if (f.boards !== null) {
    if (!f.board) return "no_board";
    if (!f.known) return "missing";
    if (f.loaded) return "ready";
  }
  if (f.fatal) return f.fatal.status === 403 ? "refused" : "unreachable";
  return f.failed ? "unreachable" : "loading";
}
