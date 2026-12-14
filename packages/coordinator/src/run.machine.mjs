// The machines of the agent runner (src/agent.mjs): a run, a question it asks, and the sign-in
// card it raises. DATA only: the runner does the writes and the effects a transition names.
// Tables: test/run.machine.test.mjs.
//
// Why they are named: flags scattered over a turn leave a combination nobody wrote down (Stop while
// the session is still opening, an answer to a question the runner no longer holds, a sign-in
// cancelled for a run that is not the one signing in) a silent no-op or a wrong end state; a
// machine decides every pair.
import { defineMachine, step } from "./machine-kit.mjs";

/**
 * A run: the reply the agent edits as its answer grows, and the label it carries.
 *
 *   queued -> starting -> running <-> asking -> ending -> done | failed | canceled
 *               ^------------ (signed out: sign in, try again) --'   |
 *                                                                     '-> unsettled (the label did not land)
 *
 * `stop` is the owner's Stop; `abort` is the runner ending the turn for a reason of its own (the
 * agent left its mode, a question it cannot refuse). Both move the run to `ending` at once.
 * `unsettled` is a run that has ended while the board refused its end label: it stays the
 * runner's, the label is tried again on the heartbeat tick, and it is `finished` once it lands.
 * `interrupted` is the end of a run whose runner died: the next runner start writes it, because
 * nothing else is left to say how the run ended.
 */
// How a run ends, once its label is on the board: the label it was given.
const ENDS = [
  { to: "canceled", guard: (c) => c?.result === "canceled" },
  { to: "failed", guard: (c) => c?.result === "failed" },
  { to: "done", guard: (c) => c?.result === "done" },
];

export const RUN = defineMachine({
  name: "run",
  initial: "queued",
  events: ["dequeue", "session_open", "prompt_sent", "needs_login", "ask_raised", "answer", "stop", "abort", "adapter_end", "adapter_error", "runner_restart", "label_failed", "finished"],
  states: {
    // Waiting for its thread's turn (one at a time per thread, a few threads at once).
    queued: {
      on: {
        dequeue: { to: "starting" },
        stop: { to: "canceled", effects: ["post-canceled"] },
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    // The reply is posted; the session is opening (and, if the harness is signed out, signing in).
    // Stop is honoured here: the prompt is never sent.
    starting: {
      on: {
        session_open: { to: "starting" },
        prompt_sent: { to: "running" },
        stop: { to: "ending", effects: ["abort-login", "skip-prompt"] },
        abort: { to: "ending", effects: ["session-cancel", "skip-prompt"] },
        adapter_error: { to: "ending" },
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    running: {
      on: {
        // The harness refused the prompt: it is signed out. The run signs it in and tries again.
        needs_login: { to: "starting" },
        ask_raised: { to: "asking" },
        stop: { to: "ending", effects: ["session-cancel"] },
        abort: { to: "ending", effects: ["session-cancel"] },
        adapter_end: { to: "ending" },
        adapter_error: { to: "ending" },
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    // Waiting on its owner. Stop is honoured here too: the question is answered no.
    asking: {
      on: {
        answer: { to: "running" },
        stop: { to: "ending", effects: ["session-cancel", "deny-asks"] },
        abort: { to: "ending", effects: ["session-cancel", "deny-asks"] },
        adapter_end: { to: "ending" },
        adapter_error: { to: "ending" },
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    // The answer is written out for the final time and the label says how it ended.
    ending: {
      on: {
        finished: ENDS,
        // The board refused the end label (every try): the run is not let go, the label is owed.
        label_failed: { to: "unsettled", effects: ["retry-label"] },
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    // Ended, but the board still says `running`: the label is tried again on the heartbeat tick, and
    // the feed hears of the end when it lands. A Stop is said to a run that has ended.
    unsettled: {
      on: {
        finished: ENDS,
        runner_restart: { to: "interrupted", effects: ["post-interrupted"] },
      },
    },
    done: { terminal: true },
    failed: { terminal: true },
    canceled: { terminal: true },
    interrupted: { terminal: true },
  },
});

/**
 * A question under a run (`ask=permission`): answered allow or deny by its owner in person,
 * expired when nobody answers in time, orphaned when the runner that asked it died. Anything said
 * to an ask that has left `raised` is said to a closed question.
 *
 * `answered`, `denied` and `expired` are decided: the agent has its answer, and the label that
 * says so is being written. It is `closed` once the label lands; while the board refuses it the
 * question is `unsettled`, and the label is tried again on the heartbeat tick (so the next start
 * does not call an answered question `expired`).
 */
const LABELLING = {
  on: {
    labelled: { to: "closed" },
    label_failed: { to: "unsettled", effects: ["retry-label"] },
  },
};

export const ASK = defineMachine({
  name: "ask",
  initial: "raised",
  events: ["allow", "deny", "cancel", "timeout", "runner_restart", "labelled", "label_failed"],
  states: {
    raised: {
      on: {
        allow: { to: "answered", effects: ["label-answer"] },
        deny: { to: "denied", effects: ["label-answer"] },
        cancel: { to: "denied", effects: ["label-answer"] },
        timeout: { to: "expired", effects: ["label-expired"] },
        runner_restart: { to: "orphaned", effects: ["label-expired"] },
      },
    },
    answered: LABELLING,
    denied: LABELLING,
    expired: LABELLING,
    unsettled: { on: { labelled: { to: "closed" } } },
    closed: { terminal: true },
    orphaned: { terminal: true },
  },
});

/**
 * The sign-in card (`ask=login`): the harness's login CLI printed its prompt, the owner opens the
 * page and (for a code that must be pasted) hands the code to the gateway and says `sent`, the
 * runner reads it and types it in. The only answers that mean anything are `sent` and `cancel`: an
 * `allow` or `deny` is for a permission question and is refused here, never read as a cancel.
 */
export const LOGIN_ASK = defineMachine({
  name: "login_ask",
  initial: "needed",
  events: ["prompt_posted", "cli_waiting", "sent", "secret_read", "cli_done", "cli_failed", "cancel", "timeout", "allow", "deny"],
  states: {
    // The harness refused with authRequired; the CLI is starting.
    needed: {
      on: {
        prompt_posted: { to: "prompted", effects: ["post-card"] },
        cli_failed: { to: "failed", effects: ["edit-card"] },
        cancel: { to: "cancelled", effects: ["abort-login"] },
        timeout: { to: "expired", effects: ["abort-login"] },
      },
    },
    // The card is on the board. A `sent` that arrives before the runner waits for it is kept.
    prompted: {
      on: {
        cli_waiting: { to: "waiting_secret" },
        sent: { to: "prompted", effects: ["buffer-sent"] },
        cli_done: { to: "done", effects: ["edit-card"] },
        cli_failed: { to: "failed", effects: ["edit-card"] },
        cancel: { to: "cancelled", effects: ["abort-login", "edit-card"] },
        timeout: { to: "expired", effects: ["abort-login", "edit-card"] },
      },
    },
    waiting_secret: {
      on: {
        sent: { to: "secret_sent", effects: ["read-secret"] },
        // The CLI can end while the card still waits for a paste (the owner signed in another way).
        cli_done: { to: "done", effects: ["edit-card"] },
        cli_failed: { to: "failed", effects: ["edit-card"] },
        cancel: { to: "cancelled", effects: ["abort-login", "edit-card"] },
        timeout: { to: "expired", effects: ["abort-login", "edit-card"] },
      },
    },
    secret_sent: {
      on: {
        secret_read: { to: "secret_read", effects: ["type-secret"] },
        cli_done: { to: "done", effects: ["edit-card"] },
        cli_failed: { to: "failed", effects: ["edit-card"] },
        cancel: { to: "cancelled", effects: ["abort-login", "edit-card"] },
        timeout: { to: "expired", effects: ["abort-login", "edit-card"] },
      },
    },
    secret_read: {
      on: {
        cli_done: { to: "done", effects: ["edit-card"] },
        cli_failed: { to: "failed", effects: ["edit-card"] },
        cancel: { to: "cancelled", effects: ["abort-login", "edit-card"] },
        timeout: { to: "expired", effects: ["abort-login", "edit-card"] },
      },
    },
    done: { terminal: true },
    failed: { terminal: true },
    cancelled: { terminal: true },
    expired: { terminal: true },
  },
});

/** What an owner's answer is, as an event of the question it was said to. */
export const ANSWER_EVENT = { allow: "allow", allow_session: "allow", deny: "deny", cancel: "cancel", sent: "sent" };

/**
 * Moves `holder.state` (a run, an ask or a login card) by one event. Returns the step result;
 * a refusal changes nothing. Never throws.
 */
export function move(machine, holder, event, ctx) {
  const r = step(machine, holder.state, event, ctx);
  if (r.ok) holder.state = r.state;
  return r;
}
