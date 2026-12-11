// The idempotency machine (src/idempotency.machine.js): every (state, event) pair decided, and
// the state a stored row is in at a given time.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.mjs";
import { DONE_MS, PENDING_MS, idempotency, idempotencyState } from "../src/idempotency.machine.js";

const no = { refused: "no-transition" };

test("idempotency: every pair of (state, event) is decided", () => {
  const decided = expectTable(idempotency, {
    // No row (never made, given back, or past its time): a request with a key starts the run.
    absent: {
      begin: { to: "pending", effects: ["record-pending", "launch"] },
      finish: no, // nothing was started under this key
      fail: no,
      expire: no, // nothing to expire
    },
    // The first request is launching. A repeat does not launch a second.
    pending: {
      begin: { to: "pending", effects: ["refuse-in-progress"] },
      finish: { to: "done", effects: ["store-result"] },
      fail: { to: "absent", effects: ["forget"] }, // a launch that failed keeps nothing: the retry runs
      expire: { to: "absent", effects: ["forget"] }, // the first request died before it could say
    },
    // The first request ended with a run: a repeat is answered with that result.
    done: {
      begin: { to: "done", effects: ["replay"] },
      finish: no,
      fail: no, // a finished request is never taken back by a late failure
      expire: { to: "absent", effects: ["forget"] },
    },
  });
  assert.equal(decided, 12);
  assert.deepEqual(idempotency.terminalStates, []);
});

test("idempotency: a row's state is read from the clock (a row past its time is no row)", () => {
  const now = 1_000_000;
  assert.equal(idempotencyState(null, now), "absent");
  assert.equal(idempotencyState({ state: "pending", expires_at: now + 1 }, now), "pending");
  assert.equal(idempotencyState({ state: "pending", expires_at: now }, now), "absent");
  assert.equal(idempotencyState({ state: "done", expires_at: now + DONE_MS }, now), "done");
  assert.equal(idempotencyState({ state: "done", expires_at: now - 1 }, now), "absent");
  assert.equal(idempotencyState({ state: "nonsense", expires_at: now + 5 }, now), "absent", "a state nobody wrote is no state");
  assert.ok(DONE_MS === 10 * 60 * 1000, "a repeat within ten minutes returns the first run");
  assert.ok(PENDING_MS < DONE_MS && PENDING_MS >= 60_000, "a request that died frees its key within minutes, never within seconds");
});
