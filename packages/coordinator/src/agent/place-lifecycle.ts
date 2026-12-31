// The place of a turn: a runner works on a few threads at once, and a turn that waits for its owner's answer gives its
// place to another thread meanwhile. DATA only: agent/places.ts does the effects. Table: test/place-lifecycle.test.ts.
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

/**
 *   working --wait--> waiting --resume--> returning --granted--> working
 *      ^                 ^---------- wait ----'                     |
 *      '--------------------------------------------- end --> over -'
 *
 * `returning`: its answer has come and it stands in line for a place again. A turn that asks something else, or that
 * ends, while it stands in line leaves the line.
 */
export const placeLifecycle = defineLifecycle({
  name: "place",
  initial: "working",
  events: ["wait", "resume", "granted", "end"],
  states: {
    working: {
      on: {
        wait: { to: "waiting", effects: ["free-place"] },
        end: { to: "over", effects: ["free-place"] },
      },
    },
    waiting: {
      on: {
        resume: { to: "returning", effects: ["join-line"] },
        end: { to: "over" },
      },
    },
    returning: {
      on: {
        granted: { to: "working" },
        wait: { to: "waiting", effects: ["leave-line"] },
        end: { to: "over", effects: ["leave-line"] },
      },
    },
    over: { terminal: true },
  },
});
