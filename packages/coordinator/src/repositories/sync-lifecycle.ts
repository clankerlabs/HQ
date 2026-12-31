// The lifecycles of `hq pod sync` as it runs on (src/repositories/sync-daemon.ts). DATA only: the daemon does the effects.
// Table: test/sync-lifecycle.test.ts.
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

/**
 * One sync at a time. What asks for one while it runs (the timer, news of a head) gets one more after it, whatever
 * the number that asked.
 *
 *   idle --wanted--> syncing --wanted--> stale
 *    ^------ended------'  ^------ended-----'
 */
export const syncLifecycle = defineLifecycle({
  name: "sync",
  initial: "idle",
  events: ["wanted", "ended"],
  states: {
    idle: { on: { wanted: { to: "syncing", effects: ["sync"] } } },
    syncing: { on: { wanted: { to: "stale" }, ended: { to: "idle" } } },
    stale: {
      on: {
        wanted: { to: "stale" },
        ended: { to: "syncing", effects: ["sync-soon"] },
      },
    },
  },
});
