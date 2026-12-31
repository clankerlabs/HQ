// src/chat/run-card-lifecycle.ts -- what an agent's run card and a question card SHOW, as two lifecycles.
// Nothing here is stored: the board keeps labels only the agent moves
// (`run=running|done|failed|canceled|interrupted`, `ask`, `answer`), and an agent that died leaves
// them as they were. So a card is DERIVED from what is observed: the label, and what this browser
// can see of the agent (offline, silent) and of the parts (a gap). `cardOf` folds those
// observations through the lifecycle, in a fixed order, and the state it ends in is what is drawn.
// A refused event is skipped (an observation that cannot matter in that state), never an error.
//
// RUN CARD
//   running      the label says working and the agent is there
//   stopping     I pressed Stop; the agent has not answered it yet
//   stale        the label says working but the agent is offline or silent: nothing is being done,
//                and Stop and the live buttons of its questions are gone ("no longer responding")
//   done | failed | canceled | interrupted   the label (interrupted: the runner restarted, or a
//                label this app does not know: shown honestly, never as working)
//   truncated    done, but a part of the answer is missing: "load the rest"
//
// ASK CARD
//   pending      waiting for its owner; the buttons are shown to the owner only
//   answering    my answer is posted (or on its way) and the agent has not taken it yet
//   answered     the agent marked it (allow, deny, called off, signed in...)
//   expired      its run is over with no answer: no buttons any more
//   foreign      someone else's agent asks: I only see that it waits for them

import {
  defineLifecycle,
  transition,
  type Lifecycle,
} from "@clankerlabs/common/core/lifecycle";

export const runCard = defineLifecycle({
  name: "run_card",
  initial: "running",
  events: [
    "label_done",
    "label_failed",
    "label_canceled",
    "label_interrupted",
    "stop_sent",
    "went_quiet",
    "heard_again",
    "parts_gap",
    "parts_loaded",
  ],
  states: {
    running: {
      on: {
        label_done: { to: "done" },
        label_failed: { to: "failed" },
        label_canceled: { to: "canceled" },
        label_interrupted: { to: "interrupted" },
        stop_sent: { to: "stopping" },
        went_quiet: { to: "stale" },
      },
    },
    stopping: {
      on: {
        label_done: { to: "done" },
        label_failed: { to: "failed" },
        label_canceled: { to: "canceled" },
        label_interrupted: { to: "interrupted" },
        went_quiet: { to: "stale" },
      },
    },
    stale: {
      on: {
        label_done: { to: "done" },
        label_failed: { to: "failed" },
        label_canceled: { to: "canceled" },
        label_interrupted: { to: "interrupted" },
        heard_again: { to: "running" },
      },
    },
    done: { on: { parts_gap: { to: "truncated" } } },
    truncated: { on: { parts_loaded: { to: "done" } } },
    failed: { terminal: true },
    canceled: { terminal: true },
    interrupted: { terminal: true },
  },
});

export const askCard = defineLifecycle({
  name: "ask_card",
  initial: "pending",
  events: [
    "not_mine",
    "answer_posted",
    "board_answered",
    "board_expired",
    "went_stale",
  ],
  states: {
    pending: {
      on: {
        not_mine: { to: "foreign" },
        answer_posted: { to: "answering" },
        board_answered: { to: "answered" },
        board_expired: { to: "expired" },
        went_stale: { to: "expired" },
      },
    },
    answering: {
      on: {
        board_answered: { to: "answered" },
        board_expired: { to: "expired" },
        went_stale: { to: "expired" },
      },
    },
    foreign: {
      on: {
        board_answered: { to: "answered" },
        board_expired: { to: "expired" },
        went_stale: { to: "expired" },
      },
    },
    // The agent may mark a question the moment before its run ended: a late answer still counts.
    expired: { on: { board_answered: { to: "answered" } } },
    answered: { terminal: true },
  },
});

/** The state a lifecycle ends in when the observations are applied in order; one it refuses is skipped. */
function fold<S extends string, E extends string>(
  lifecycle: Lifecycle<S, E>,
  events: readonly E[],
): S {
  let state: S = lifecycle.initial;
  for (const e of events) {
    const r = transition(lifecycle, state, e);
    if (r.ok) state = r.state;
  }
  return state;
}

export type RunCardState = (typeof runCard.stateNames)[number];
type RunCardEvent = (typeof runCard.events)[number];
export type AskCardState = (typeof askCard.stateNames)[number];
type AskCardEvent = (typeof askCard.events)[number];

/** What a browser observes of a run card. */
export interface RunCardObservation {
  /** The run label's value (`running`, `done`, ...); anything else is shown as interrupted. */
  label?: unknown;
  stopping?: boolean;
  quiet?: boolean;
  gap?: boolean;
}

/** What a browser observes of a question card. */
export interface AskCardObservation {
  mine?: boolean;
  answer?: string | null;
  posted?: boolean;
  stale?: boolean;
}

const RUN_LABEL: Readonly<Record<string, RunCardEvent>> = {
  done: "label_done",
  failed: "label_failed",
  canceled: "label_canceled",
  cancelled: "label_canceled",
  interrupted: "label_interrupted",
};

/**
 * The run card's state. `obs`: { label (the run label's value), stopping (my Stop is posted),
 * quiet (the agent is offline or silent), gap (a part of the answer is missing) }.
 * A label that is not `running` and not one this app knows is `interrupted`: never "working".
 */
export function runCardState({
  label,
  stopping = false,
  quiet = false,
  gap = false,
}: RunCardObservation): RunCardState {
  const events: RunCardEvent[] = [];
  if (label !== "running")
    events.push(
      (typeof label === "string" && RUN_LABEL[label]) || "label_interrupted",
    );
  if (stopping) events.push("stop_sent");
  if (quiet) events.push("went_quiet");
  if (gap) events.push("parts_gap");
  return fold(runCard, events);
}

/**
 * The question card's state. `obs`: { mine (one of MY agents asked), answer (the label's value, or
 * null), posted (my answer is posted), stale (past its window, or its run is over) }.
 */
export function askCardState({
  mine,
  answer = null,
  posted = false,
  stale = false,
}: AskCardObservation): AskCardState {
  const events: AskCardEvent[] = [];
  if (!mine) events.push("not_mine");
  if (posted) events.push("answer_posted");
  if (stale) events.push("went_stale");
  if (answer === "expired") events.push("board_expired");
  else if (answer !== null && answer !== undefined)
    events.push("board_answered");
  return fold(askCard, events);
}
