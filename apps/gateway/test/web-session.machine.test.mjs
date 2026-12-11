// The web session machine (src/web-session.machine.js): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.mjs";
import { webSession } from "../src/web-session.machine.js";

const no = { refused: "no-transition" };

test("web_session: every pair of (state, event) is decided", () => {
  const decided = expectTable(webSession, {
    pending: {
      claim: { to: "claimed", effects: ["delete-session"] },
      mint_done: no, // nothing was claimed
      mint_failed: no,
    },
    claimed: {
      claim: no, // the second request finds it taken
      mint_done: { to: "spent", effects: ["blank-github-token"] },
      mint_failed: { to: "spent", effects: ["blank-github-token"] }, // a failed mint spends it too
    },
    spent: { claim: no, mint_done: no, mint_failed: no },
  });
  assert.equal(decided, 9);
  assert.deepEqual(webSession.terminalStates, ["spent"]);
});
