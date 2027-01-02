// One channel shared with another HQ, as a lifecycle (src/shares/store.ts holds its state).
//
//   invited   a link was made and nobody has used it; it runs out by itself
//   accepted  the other HQ holds a key of its own, and the link is worth nothing any more
//   ended     stopped by either side, or never accepted in time: the row is deleted, so the key opens nothing
//
// The table test is test/share-lifecycle.test.ts.
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const shareLifecycle = defineLifecycle({
  name: "share",
  initial: "invited",
  events: ["accept", "stop", "expire"],
  states: {
    invited: {
      on: {
        accept: { to: "accepted", effects: ["new-key"] },
        stop: { to: "ended", effects: ["forget"] },
        expire: { to: "ended", effects: ["forget"] },
      },
    },
    accepted: {
      on: { stop: { to: "ended", effects: ["forget"] } },
    },
    ended: { terminal: true },
  },
});
