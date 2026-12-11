// The making of a board, as a machine (the registry object, src/board/object.js, holds its state).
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
// The kit is lib/machine-kit.mjs (plain JavaScript, generated from the shared kit): the launcher
// has no node_modules of the shared package. The table test is test/board.machine.test.mjs.
import { defineMachine } from "./machine-kit.mjs";

export const board = defineMachine({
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
