// test/board-phase.test.ts -- the word for each thing that can stand between a person and a board.

import test from "node:test";
import assert from "node:assert/strict";

import { boardPhase, type BoardFacts } from "../src/chat/board-phase.ts";

const READY: BoardFacts = {
  session: null,
  config: { workspace: "ops", error: null },
  boards: 2,
  board: "ops",
  known: true,
  loaded: true,
  fatal: null,
  failed: false,
};
const phase = (over: Partial<BoardFacts>) => boardPhase({ ...READY, ...over });

test("each fact has its phase", () => {
  assert.equal(phase({}), "ready");
  assert.equal(phase({ session: { denied: true } }), "refused");
  assert.equal(phase({ session: { denied: false } }), "unreachable");
  assert.equal(phase({ config: null }), "loading");
  assert.equal(phase({ config: { workspace: "", error: null } }), "unset");
  assert.equal(
    phase({ config: { workspace: "", error: "no answer" } }),
    "unreachable",
  );
  assert.equal(phase({ boards: null, loaded: false }), "loading");
  assert.equal(
    phase({ boards: 0, board: null, known: false, loaded: false }),
    "no_board",
  );
  assert.equal(
    phase({ board: "nope", known: false, loaded: false }),
    "missing",
  );
  assert.equal(phase({ loaded: false }), "loading");
  assert.equal(phase({ loaded: false, failed: true }), "unreachable");
  assert.equal(phase({ loaded: false, fatal: { status: 403 } }), "refused");
  assert.equal(phase({ loaded: false, fatal: { status: 404 } }), "unreachable");
});

test("once shown, a failing connection does not take the board away", () => {
  assert.equal(phase({ fatal: { status: 500 }, failed: true }), "ready");
});
