// The scheduled message's machine (src/board/schedule.machine.js): every (state, event) pair decided,
// and the state a stored row is in.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.mjs";
import { scheduleMachine, scheduleState } from "../src/board/schedule.machine.js";

const no = { refused: "no-transition" };
const over = { sent: no, send_failed: no, access_unreadable: no, cancel: no, end: no };

test("schedule: every pair of (state, event) is decided", () => {
  const decided = expectTable(scheduleMachine, {
    pending: {
      sent: [
        { to: "pending", ctx: { more: true }, effects: ["arm-next", "clear-failures"] },
        { to: "done", ctx: { more: false }, effects: ["clear-next", "clear-failures"] },
      ],
      send_failed: [
        { to: "pending", ctx: { failures: 1, tries: 5 }, effects: ["count-failure", "back-off"] },
        { to: "pending", ctx: { failures: 4, tries: 5 }, effects: ["count-failure", "back-off"] },
        { to: "canceled", ctx: { failures: 5, tries: 5 }, effects: ["clear-next", "record-cancel"] }, // the last allowed try
      ],
      access_unreadable: { to: "pending", effects: ["wait-for-access"] }, // never counted as a failure
      cancel: { to: "canceled", effects: ["clear-next", "record-cancel"] },
      end: { to: "canceled", effects: ["clear-next", "record-cancel"] },
    },
    // Over is over: a send that raced a cancel, a second cancel and a late end all find it so.
    done: over,
    canceled: over,
  });
  assert.equal(decided, 15);
  assert.deepEqual([...scheduleMachine.terminalStates].sort(), ["canceled", "done"]);
});

test("schedule: the state of a stored row", () => {
  assert.equal(scheduleState({ next: 1_000, canceled: null }), "pending");
  assert.equal(scheduleState({ next: null, canceled: null }), "done");
  assert.equal(scheduleState({ next: null, canceled: { by: "x", reason: "canceled" } }), "canceled");
  // A row that was ended is canceled whatever `next` holds: ending wins over a stale time.
  assert.equal(scheduleState({ next: 1_000, canceled: { by: "x", reason: "failed" } }), "canceled");
});
