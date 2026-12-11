// A request that carries an `Idempotency-Key` is handled once, as one machine per (caller,
// workflow, key) (the `idempotency` table of the Auth object holds its state).
//
//   absent    no row: never made, given back after a failed launch, or past its time
//   pending   the first request is launching; a repeat does not launch a second one
//   done      the first request ended with a run; a repeat is answered with that result
//
// A person taps twice, or their phone retries a request whose answer was lost: both are the
// same request, and the second must neither start another run nor spend another of the
// person's runs of the window. The decision is made in ONE statement of the Auth object per
// move (an insert that finds the key taken, an update that names the state it moves from), so
// two requests at once cannot both find the key free. A launch that failed keeps nothing (the
// retry runs); a request that died while pending frees its key when its short time is up.
// The table test is test/idempotency.machine.test.mjs; the writes are `Auth` in src/auth.js and
// the caller is src/workflows.js.
import { defineMachine } from "../lib/machine-kit.mjs";

/** How long the first run's result answers a repeat. */
export const DONE_MS = 10 * 60 * 1000;
/** How long a request may be launching before its key is free again (a launch waits at most a few calls of 15 s). */
export const PENDING_MS = 2 * 60 * 1000;
/** A key is visible ASCII, 1 to 128 characters. */
export const KEY_RE = /^[\x21-\x7e]{1,128}$/;

export const idempotency = defineMachine({
  name: "idempotency",
  initial: "absent",
  events: ["begin", "finish", "fail", "expire"],
  states: {
    absent: {
      on: { begin: { to: "pending", effects: ["record-pending", "launch"] } },
    },
    pending: {
      on: {
        begin: { to: "pending", effects: ["refuse-in-progress"] },
        finish: { to: "done", effects: ["store-result"] },
        fail: { to: "absent", effects: ["forget"] },
        expire: { to: "absent", effects: ["forget"] },
      },
    },
    done: {
      on: {
        begin: { to: "done", effects: ["replay"] },
        expire: { to: "absent", effects: ["forget"] },
      },
    },
  },
});

/** The state a stored row is in at `now`: a row past its time, or in a state nobody wrote, is no row. */
export function idempotencyState(row, now) {
  if (!row || !(row.expires_at > now)) return "absent";
  return row.state === "pending" || row.state === "done" ? row.state : "absent";
}
