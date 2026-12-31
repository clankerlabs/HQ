// The table of the feed's event lifecycle (packages/coordinator/src/event-lifecycle.mjs): every (state, event) pair is
// decided here, so a state or an event added without deciding its pairs fails the build.
import test from "node:test";
import assert from "node:assert/strict";
import {
  EVENT,
  refusedForGood,
} from "@clankerlabs/coordinator/event-lifecycle";
import { expectTable } from "./kit.mjs";

const NO = { refused: true };
const row = (moves) =>
  Object.fromEntries(EVENT.events.map((e) => [e, moves[e] ?? NO]));

test("event: every pair is decided; a refusal for good parks the event and releases the place", () => {
  const n = expectTable(EVENT, {
    received: row({ handle: { to: "handling" } }),
    handling: row({
      handled: { to: "handled", effects: ["release-place"] },
      failed: [
        { to: "retrying", effects: ["retry-later"], ctx: { last: false } },
        { to: "retrying", effects: ["hold-for-restart"], ctx: { last: true } },
      ],
      refused: { to: "parked", effects: ["record-outcome", "release-place"] },
    }),
    retrying: row({ retry: { to: "handling" } }),
    handled: row({}),
    parked: row({}),
  });
  assert.equal(n, 5 * 5);
  assert.deepEqual([...EVENT.terminalStates].sort(), ["handled", "parked"]);
});

test("a 4xx is the board's no for good; a timeout, a limit, a refused token, a 5xx and a lost answer are not", () => {
  for (const status of [400, 404, 409, 410, 413, 422])
    assert.equal(refusedForGood({ status }), true, String(status));
  for (const status of [401, 403, 408, 429, 500, 503])
    assert.equal(refusedForGood({ status }), false, String(status));
  assert.equal(refusedForGood(new Error("fetch failed")), false);
  assert.equal(refusedForGood(undefined), false);
});
