// What an MCP client has said of itself so far, as one lifecycle (src/mcp/server.ts runs it). DATA only: the
// server does the writes and the effects a transition names. Table: test/mcp-session-lifecycle.test.ts.
//
// Two eras of the protocol share one process. A client of `2026-07-28` names its revision in every
// request and never handshakes; an older one agrees a revision once with `initialize` and says it is
// done with `notifications/initialized`. What the server may do depends on which it has met, and three
// loose variables used to say so (the agreed revision, whether a per-request one had been answered,
// whether the channel's follower had started), with combinations nobody wrote down.
//
//   fresh        nothing the client said fixes its era
//   per_request  a request named its revision: an unreadable line can be answered with an error
//                that has no id
//   agreed       `initialize` was answered and the revision is held (the holder keeps it)
//   ready        the client said `notifications/initialized`: the channel's events may be sent
//   closed       the client's input closed
//
// Once a revision is agreed it decides, whatever else the client does (a per-request call after it
// changes nothing, a second `initialize` agrees again and the channel's follower, if any, stays).
// `initialized` before an `initialize` is not a handshake and is ignored (refused here).
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

export const sessionLifecycle = defineLifecycle({
  name: "mcp_session",
  initial: "fresh",
  events: ["initialize", "per_request", "initialized", "close"],
  states: {
    fresh: {
      on: {
        initialize: { to: "agreed", effects: ["agree-revision"] },
        per_request: { to: "per_request" },
        close: { to: "closed" },
      },
    },
    per_request: {
      on: {
        initialize: { to: "agreed", effects: ["agree-revision"] },
        per_request: { to: "per_request" },
        close: { to: "closed" },
      },
    },
    agreed: {
      on: {
        initialize: { to: "agreed", effects: ["agree-revision"] },
        per_request: { to: "agreed" },
        initialized: { to: "ready", effects: ["follow"] },
        close: { to: "closed" },
      },
    },
    ready: {
      on: {
        initialize: { to: "ready", effects: ["agree-revision"] },
        per_request: { to: "ready" },
        initialized: { to: "ready" },
        // The channel's follower, if there is one, stops with the session.
        close: { to: "closed", effects: ["stop-follower"] },
      },
    },
    // The client's input closed: nothing it says is answered any more.
    closed: { terminal: true },
  },
});

export type SessionState = (typeof sessionLifecycle)["initial"];

/**
 * Whether a line whose request id could not be read can be answered with an error that has none.
 * A revision that was agreed decides by its own number; before any, only a client that is known to
 * speak a per-request revision has such a line.
 */
export function canAnswerUnread(
  holder: { state: SessionState; revision: string },
  atLeast: string,
): boolean {
  if (holder.state === "agreed" || holder.state === "ready")
    return holder.revision >= atLeast;
  return holder.state === "per_request";
}
