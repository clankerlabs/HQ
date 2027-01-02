// The lifecycle of a shared channel (src/shares/share-lifecycle.ts): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.ts";
import { shareLifecycle } from "../src/shares/share-lifecycle.ts";

const no = { refused: "no-transition" } as const;

test("share: every pair of (state, event) is decided", () => {
  const decided = expectTable(shareLifecycle, {
    invited: {
      accept: { to: "accepted", effects: ["new-key"] },
      stop: { to: "ended", effects: ["forget"] },
      expire: { to: "ended", effects: ["forget"] },
    },
    accepted: {
      accept: no, // a link is used once
      stop: { to: "ended", effects: ["forget"] },
      expire: no, // only the link runs out
    },
    ended: { accept: no, stop: no, expire: no },
  });
  assert.equal(decided, 9);
  assert.deepEqual(shareLifecycle.terminalStates, ["ended"]);
});
