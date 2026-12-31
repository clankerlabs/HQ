// The tables of the agent runner's lifecycles (packages/coordinator/src/agent/run-lifecycle.ts): every (state, event) pair is
// decided here, so a state or an event added without deciding its pairs fails the build.
import test from "node:test";
import assert from "node:assert/strict";
import {
  askLifecycle,
  loginAskLifecycle,
  runLifecycle,
} from "@clankerlabs/coordinator/agent/run-lifecycle";
import { move } from "@clankerlabs/coordinator/board/move";
import { expectTable } from "./kit.ts";

const NO = { refused: true } as const;
/** A row of refusals for every event not listed in `moves`. */
const row = (
  lifecycle: { events: readonly string[] },
  moves: Record<string, unknown>,
) => Object.fromEntries(lifecycle.events.map((e) => [e, moves[e] ?? NO]));

test("run: every pair is decided", () => {
  const stop = (to: string, effects: string[]) => ({ to, effects });
  const finished = (to: string) => ({ to, ctx: { result: to } });
  const ends = [
    finished("canceled"),
    finished("failed"),
    finished("done"),
    { refused: "guard-refused", ctx: { result: "elsewhere" } },
  ];
  const n = expectTable(runLifecycle, {
    queued: row(runLifecycle, {
      dequeue: { to: "starting" },
      stop: stop("canceled", ["post-canceled"]),
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    starting: row(runLifecycle, {
      session_open: { to: "starting" },
      prompt_sent: { to: "running" },
      stop: stop("ending", ["abort-login", "skip-prompt"]),
      abort: { to: "ending", effects: ["session-cancel", "skip-prompt"] },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    running: row(runLifecycle, {
      needs_login: { to: "starting" },
      ask_raised: { to: "asking" },
      stop: stop("ending", ["session-cancel"]),
      abort: { to: "ending", effects: ["session-cancel"] },
      adapter_end: { to: "ending" },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    asking: row(runLifecycle, {
      answer: { to: "running" },
      stop: stop("ending", ["session-cancel", "deny-asks"]),
      abort: { to: "ending", effects: ["session-cancel", "deny-asks"] },
      adapter_end: { to: "ending" },
      adapter_error: { to: "ending" },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    ending: row(runLifecycle, {
      finished: ends,
      label_failed: { to: "unsettled", effects: ["retry-label"] },
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    // Ended with its label refused: still the runner's, a Stop or an abort is said to an ended run.
    unsettled: row(runLifecycle, {
      finished: ends,
      runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
    }),
    done: row(runLifecycle, {}),
    failed: row(runLifecycle, {}),
    canceled: row(runLifecycle, {}),
    interrupted: row(runLifecycle, {}),
  });
  assert.equal(n, 10 * 13);
});

test("ask: every pair is decided, and a question that has left `raised` is closed to every answer", () => {
  const closed = row(askLifecycle, {});
  // Decided: closed to every answer, and closed for good once its label is on the board.
  const labelling = row(askLifecycle, {
    labelled: { to: "closed" },
    label_failed: { to: "unsettled", effects: ["retry-label"] },
  });
  const n = expectTable(askLifecycle, {
    raised: row(askLifecycle, {
      allow: { to: "answered", effects: ["label-answer"] },
      deny: { to: "denied", effects: ["label-answer"] },
      cancel: { to: "denied", effects: ["label-answer"] },
      runner_restart: { to: "orphaned", effects: ["label-expired"] },
    }),
    answered: labelling,
    denied: labelling,
    orphaned: labelling,
    unsettled: row(askLifecycle, { labelled: { to: "closed" } }),
    closed,
  });
  assert.equal(n, 6 * 6);
});

test("login_ask: every pair is decided; allow and deny are never an answer to a sign-in", () => {
  const stopped = { effects: ["abort-login", "edit-card"] };
  const closed = row(loginAskLifecycle, {});
  const active = (extra: {
    cli_done: { to: string; effects: string[] };
    cli_waiting?: { to: string };
    sent?: { to: string; effects: string[] };
    secret_read?: { to: string; effects: string[] };
  }) =>
    row(loginAskLifecycle, {
      cli_failed: { to: "failed", effects: ["edit-card"] },
      cancel: { to: "cancelled", ...stopped },
      timeout: { to: "expired", ...stopped },
      ...extra,
    });
  const n = expectTable(loginAskLifecycle, {
    needed: row(loginAskLifecycle, {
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
  assert.equal(move(runLifecycle, run, "stop").ok, true);
  assert.equal(run.state, "ending");
  // the same Stop again, and an event the lifecycle does not know, change nothing
  assert.equal(move(runLifecycle, run, "stop").ok, false);
  assert.equal(
    (move(runLifecycle, run, "no-such-event") as { reason?: string }).reason,
    "unknown-event",
  );
  assert.equal(run.state, "ending");
  assert.equal(
    (move(runLifecycle, { state: "nonsense" }, "stop") as { reason?: string })
      .reason,
    "unknown-state",
  );
});
