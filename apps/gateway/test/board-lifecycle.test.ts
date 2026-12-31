// The board lifecycle (src/board/board-lifecycle.ts): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.ts";
import { boardLifecycle } from "../src/board/board-lifecycle.ts";

const no = { refused: "no-transition" } as const;

test("board: every pair of (state, event) is decided", () => {
  const decided = expectTable(boardLifecycle, {
    absent: {
      create: { to: "creating", effects: ["register", "grant"] },
      finish: no, // nothing was registered
      restart: no,
    },
    creating: {
      create: { to: "creating", effects: ["resume"] }, // asked again: the creator's board, finished
      finish: { to: "ready", effects: ["mark-ready"] },
      restart: { to: "creating", effects: ["resume"] }, // a start finishes what a crash cut short
    },
    ready: { create: no, finish: no, restart: no }, // found, not made again
  });
  assert.equal(decided, 9);
  assert.deepEqual(boardLifecycle.terminalStates, ["ready"]);
});
