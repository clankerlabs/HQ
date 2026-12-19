// The state of a review (src/reviews.js; the `reviews.state` column holds it), as one machine.
//
//   open               nothing is decided on the latest revision
//   changes_requested  a person asked for changes
//   approved           a person approved
//   closed             a person closed it: it takes no new revision
//
// Two things move it. A PERSON decides, from any state to any state (`reopen`, `request_changes`,
// `approve`, `close`; deciding what it already is changes nothing). A new REVISION is new work, so a
// decision on the old head does not carry over: it puts the review back to `open`, and a closed one
// refuses it. An agent's token never decides (reviews.js says so before it asks this table).
//
// The decision's event is named by the state asked for (`DECIDE`), and the words said on the board
// for a move are `SAID`, both keyed by the machine's own states, so a state added here without
// them fails test/review.machine.test.mjs. The table test is that file.
import { defineMachine } from "../lib/machine-kit.mjs";

const decisions = (open) => ({
  reopen: { to: "open" },
  request_changes: { to: "changes_requested" },
  approve: { to: "approved" },
  close: { to: "closed" },
  ...open,
});

export const review = defineMachine({
  name: "review",
  initial: "open",
  events: ["revise", "reopen", "request_changes", "approve", "close"],
  states: {
    open: { on: decisions({ revise: { to: "open" } }) },
    changes_requested: { on: decisions({ revise: { to: "open" } }) },
    approved: { on: decisions({ revise: { to: "open" } }) },
    // Closed takes no revision (a refusal): a person reopens it first.
    closed: { on: decisions({}) },
  },
});

/** The event that asks for a state: `PATCH {state}` names the state, the machine moves on events. */
export const DECIDE = Object.freeze({ open: "reopen", changes_requested: "request_changes", approved: "approve", closed: "close" });

/** What the board's thread is told when a person moves the review to a state. */
export const SAID = Object.freeze({ open: "Reopened", changes_requested: "Changes requested", approved: "Approved", closed: "Closed" });

/** The states of a review, in the order the machine lists them. */
export const REVIEW_STATES = review.stateNames;
