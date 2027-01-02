// The state of a review (src/workspace/reviews.ts; the `reviews.state` column holds it), as one lifecycle.
//
//   open               nothing is decided on the latest revision
//   changes_requested  a person asked for changes
//   approved           a person approved
//   closed             a person closed it: it takes no new revision
//
// Two things move it. PEOPLE decide, from any state to any state (`reopen`, `request_changes`, `approve`, `close`): each
// has a decision of their own, and `standing` says what they come to. Closing and reopening are anybody's. A new REVISION is new work, so a
// decision on the old head does not carry over: it puts the review back to `open`, and a closed one
// refuses it. An agent's token never decides (reviews.ts says so before it asks this table).
//
// The decision's event is named by the state asked for (`DECIDE`), and the words said on the board
// for a move are `SAID`, both keyed by the lifecycle's own states, so a state added here without
// them fails test/review-lifecycle.test.ts. The table test is that file.
import { isSameName } from "@clankerlabs/common/core/values";
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export type ReviewState = "open" | "changes_requested" | "approved" | "closed";
export type ReviewEvent =
  | "revise"
  | "reopen"
  | "request_changes"
  | "approve"
  | "close";

const decisions = {
  reopen: { to: "open" },
  request_changes: { to: "changes_requested" },
  approve: { to: "approved" },
  close: { to: "closed" },
} as const;
const revisable = { ...decisions, revise: { to: "open" } } as const;

export const reviewLifecycle = defineLifecycle<ReviewState, ReviewEvent>({
  name: "review",
  initial: "open",
  events: ["revise", "reopen", "request_changes", "approve", "close"],
  states: {
    open: { on: revisable },
    changes_requested: { on: revisable },
    approved: { on: revisable },
    // Closed takes no revision (a refusal): a person reopens it first.
    closed: { on: decisions },
  },
});

/** The event that asks for a state: `PATCH {state}` names the state, the lifecycle moves on events. */
export const DECIDE: Readonly<Record<ReviewState, ReviewEvent>> = {
  open: "reopen",
  changes_requested: "request_changes",
  approved: "approve",
  closed: "close",
};

/** What one person says of the latest revision. */
export type Decision = "approved" | "changes_requested";
export interface PersonDecision {
  readonly login: string;
  readonly decision: Decision;
  /** What they said with it. */
  readonly note: string | null;
}

/** Who was asked and has not approved. */
export const waitingFor = (
  reviewers: readonly string[],
  decisions: readonly PersonDecision[],
): string[] =>
  reviewers.filter(
    (login) =>
      !decisions.some(
        (d) => d.decision === "approved" && isSameName(d.login, login),
      ),
  );

/**
 * What the decisions come to: one request for changes holds the review, and it is approved once everyone who was asked
 * approved (anybody, when nobody was asked by name).
 */
export function standing(
  reviewers: readonly string[],
  decisions: readonly PersonDecision[],
): ReviewState {
  if (decisions.some((d) => d.decision === "changes_requested"))
    return "changes_requested";
  return decisions.length && !waitingFor(reviewers, decisions).length
    ? "approved"
    : "open";
}

/** What the board's thread is told when a person moves the review to a state. */
export const SAID: Readonly<Record<ReviewState, string>> = {
  open: "Reopened",
  changes_requested: "Changes requested",
  approved: "Approved",
  closed: "Closed",
};

/** The states of a review, in the order the lifecycle lists them. */
export const REVIEW_STATES: readonly ReviewState[] = reviewLifecycle.stateNames;
export const isReviewState = (value: unknown): value is ReviewState =>
  REVIEW_STATES.some((s) => s === value);
