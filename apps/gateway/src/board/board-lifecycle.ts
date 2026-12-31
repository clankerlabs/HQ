// The making of a board, as a lifecycle (the registry object, src/board/object.ts, holds its state).
//
//   absent    no board of that name
//   creating  the registry names the creator (written FIRST) but the grants are not all in place:
//             the board is not served, whoever asks for the name gets the creator's board, and a
//             restart finishes what was started
//   ready     the creator manages, everyone else holds the member set; a board is never unmade here
//
// Registry first, grants second, `ready` last, each one write: a crash between any two leaves
// `creating`, which `finish` completes without repeating what is done. Two people asking for one
// name at once meet the one registry object, which takes them in turn: the first is the creator;
// the second finds the name taken.
//
// The table test is test/board-lifecycle.test.mjs.
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const boardLifecycle = defineLifecycle({
  name: "board",
  initial: "absent",
  events: ["create", "finish", "restart"],
  states: {
    absent: {
      on: {
        create: { to: "creating", effects: ["register", "grant"] },
      },
    },
    creating: {
      on: {
        // Someone asks for a name that is being made: they get the creator's board once it is ready.
        create: { to: "creating", effects: ["resume"] },
        finish: { to: "ready", effects: ["mark-ready"] },
        restart: { to: "creating", effects: ["resume"] },
      },
    },
    ready: { terminal: true },
  },
});
