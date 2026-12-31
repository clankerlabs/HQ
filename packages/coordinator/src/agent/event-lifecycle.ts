// The lifecycle of one event of the board's feed, as the agent runner (agent/feed.ts)
// takes it in. DATA only: the runner does the effects a transition names. Table:
// test/event-lifecycle.test.ts.
//
// Why it is named: the place the runner saves in the feed stays before the oldest event not handled
// to a recorded state. An event the board refuses for good (a 4xx: the message it answers is gone,
// say) used to stay "not handled" for ever, so the saved place never passed it and every restart
// read it again. Here such an event is parked: its outcome is said once and the place moves on.
import { statusOf } from "../client/errors.ts";
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

/**
 *   received -> handling -> handled
 *                  |  ^---- retrying (a failure that may pass: tried again a little later)
 *                  '------> parked (refused for good: said once, and the place moves past it)
 *
 * A `retrying` event that has used its tries waits for the next start (the saved place stays
 * before it, so the restart reads it again): that is its way out.
 */
export const eventLifecycle = defineLifecycle({
  name: "event",
  initial: "received",
  events: ["handle", "handled", "failed", "refused", "retry"],
  states: {
    received: {
      on: {
        handle: { to: "handling" },
      },
    },
    // `handle` ran: its work (if any) is under way.
    handling: {
      on: {
        handled: { to: "handled", effects: ["release-place"] },
        failed: [
          {
            to: "retrying",
            guard: (c?: { last?: boolean }) => c?.last !== true,
            effects: ["retry-later"],
          },
          { to: "retrying", effects: ["hold-for-restart"] },
        ],
        refused: { to: "parked", effects: ["record-outcome", "release-place"] },
      },
    },
    retrying: {
      on: {
        retry: { to: "handling" },
      },
    },
    handled: { terminal: true },
    parked: { terminal: true },
  },
});

/**
 * Is a failure the board's no for good? A 4xx is, except a request timeout or a limit (408, 429) and
 * a refused token (401, 403: the runner is started again with a fresh one and reads the event again).
 * A failure with no status (the board unreachable, an answer lost) may pass.
 */
export function refusedForGood(e: unknown): boolean {
  const s = statusOf(e);
  return (
    s !== undefined && s >= 400 && s < 500 && ![401, 403, 408, 429].includes(s)
  );
}
