// The tables of the agent runner's lifecycles (packages/coordinator/src/run-lifecycle.mjs): every (state, event) pair is
// decided here, so a state or an event added without deciding its pairs fails the build.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ASK,
  LOGIN_ASK,
  RUN,
  move,
} from "@clankerlabs/coordinator/run-lifecycle";
import { expectTable } from "./kit.mjs";

const NO = { refused: true };
/** A row of refusals for every event not listed in `moves`. */
const row = (lifecycle, moves) =>
  Object.fromEntries(lifecycle.events.map((e) => [e, moves[e] ?? NO]));

test("run: every pair is decided", () => {
  const stop = (to, effects) => ({ to, effects });
  const finished = (to) => ({ to, ctx: { result: to } });
  const ends = [
    finished("canceled"),
    finished("failed"),
    finished("done"),
    { refused: "guard-refused", ctx: { result: "elsewhere" } },
  ];
  const n = expectTable(RUN, {
    queued: row(RUN, {
      dequeue: { to: "starting" },
      stop: stop("canceled", ["post-canceled"]),
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    starting: row(RUN, {
      session_open: { to: "starting" },
      prompt_sent: { to: "running" },
      stop: stop("ending", ["abort-login", "skip-prompt"]),
      abort: { to: "ending", effects: ["session-cancel", "skip-prompt"] },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    running: row(RUN, {
      needs_login: { to: "starting" },
      ask_raised: { to: "asking" },
      stop: stop("ending", ["session-cancel"]),
      abort: { to: "ending", effects: ["session-cancel"] },
      adapter_end: { to: "ending" },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    asking: row(RUN, {
      answer: { to: "running" },
      stop: stop("ending", ["session-cancel", "deny-asks"]),
      abort: { to: "ending", effects: ["session-cancel", "deny-asks"] },
      adapter_end: { to: "ending" },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    ending: row(RUN, {
      finished: ends,
      label_failed: { to: "unsettled", effects: ["retry-label"] },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    // Ended with its label refused: still the runner's, a Stop or an abort is said to an ended run.
    unsettled: row(RUN, {
      finished: ends,
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    done: row(RUN, {}),
    failed: row(RUN, {}),
    canceled: row(RUN, {}),
    interrupted: row(RUN, {}),
  });
  assert.equal(n, 10 * 13);
});

test("ask: every pair is decided, and a question that has left `raised` is closed to every answer", () => {
  const closed = row(ASK, {});
  // Decided: closed to every answer, and closed for good once its label is on the board.
  const labelling = row(ASK, {
    labelled: { to: "closed" },
    label_failed: { to: "unsettled", effects: ["retry-label"] },
  });
  const n = expectTable(ASK, {
    raised: row(ASK, {
      allow: { to: "answered", effects: ["label-answer"] },
      deny: { to: "denied", effects: ["label-answer"] },
      cancel: { to: "denied", effects: ["label-answer"] },
      runner_restart: { to: "orphaned", effects: ["label-expired"] },
    }),
    answered: labelling,
    denied: labelling,
    orphaned: labelling,
    unsettled: row(ASK, { labelled: { to: "closed" } }),
    closed,
  });
  assert.equal(n, 6 * 6);
});

test("login_ask: every pair is decided; allow and deny are never an answer to a sign-in", () => {
  const stopped = { effects: ["abort-login", "edit-card"] };
  const closed = row(LOGIN_ASK, {});
  const active = (extra) =>
    row(LOGIN_ASK, {
      cli_failed: { to: "failed", effects: ["edit-card"] },
      cancel: { to: "cancelled", ...stopped },
      timeout: { to: "expired", ...stopped },
      ...extra,
    });
  const n = expectTable(LOGIN_ASK, {
    needed: row(LOGIN_ASK, {
      prompt_posted: { to: "prompted", effects: ["post-card"] },
      cli_failed: { to: "failed", effects: ["edit-card"] },
      cancel: { to: "cancelled", effects: ["abort-login"] },
      timeout: { to: "expired", effects: ["abort-login"] },
    }),
    prompted: active({
      cli_waiting: { to: "waiting_secret" },
      sent: { to: "prompted", effects: ["buffer-sent"] },
      cli_done: { to: "done", effects: ["edit-card"] },
    }),
    // The CLI can end while the card still waits for a paste (the owner signed in another way): that is done, not a move the card refuses.
    waiting_secret: active({
      sent: { to: "secret_sent", effects: ["read-secret"] },
      cli_done: { to: "done", effects: ["edit-card"] },
    }),
    secret_sent: active({
      secret_read: { to: "secret_read", effects: ["type-secret"] },
      cli_done: { to: "done", effects: ["edit-card"] },
    }),
    secret_read: active({ cli_done: { to: "done", effects: ["edit-card"] } }),
    done: closed,
    failed: closed,
    cancelled: closed,
    expired: closed,
  });
  assert.equal(n, 9 * 10);
});

test("move changes the holder only when the step is allowed, and never throws", () => {
  const run = { state: "running" };
  assert.equal(move(RUN, run, "stop").ok, true);
  assert.equal(run.state, "ending");
  // the same Stop again, and an event the lifecycle does not know, change nothing
  assert.equal(move(RUN, run, "stop").ok, false);
  assert.equal(move(RUN, run, "no-such-event").reason, "unknown-event");
  assert.equal(run.state, "ending");
  assert.equal(
    move(RUN, { state: "nonsense" }, "stop").reason,
    "unknown-state",
  );
});
