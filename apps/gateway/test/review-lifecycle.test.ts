// The review lifecycle (src/workspace/review-lifecycle.ts): every (state, event) pair decided, and the words and
// events that are keyed by its states.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expectTable } from "./kit.ts";
import {
  DECIDE,
  REVIEW_STATES,
  SAID,
  reviewLifecycle,
} from "../src/workspace/review-lifecycle.ts";

const no = { refused: "no-transition" } as const;
const to = (state: string) => ({ to: state });
/** A decision is the same from every state: it moves to the state it names. */
const decisions = {
  reopen: to("open"),
  request_changes: to("changes_requested"),
  approve: to("approved"),
  close: to("closed"),
};

test("review: every pair of (state, event) is decided", () => {
  const decided = expectTable(reviewLifecycle, {
    open: { revise: to("open"), ...decisions },
    changes_requested: { revise: to("open"), ...decisions }, // a new head: the old decision does not carry over
    approved: { revise: to("open"), ...decisions },
    closed: { revise: no, ...decisions }, // a closed review takes no revision; a person may still decide it
  });
  assert.equal(decided, 20);
  assert.equal(reviewLifecycle.initial, "open");
  assert.deepEqual(reviewLifecycle.terminalStates, []);
});

test("review: a decision's event and its words are keyed by the lifecycle's own states", () => {
  assert.deepEqual(Object.keys(DECIDE).sort(), [...REVIEW_STATES].sort());
  assert.deepEqual(Object.keys(SAID).sort(), [...REVIEW_STATES].sort());
  // Asking for a state is the event that moves to it, from every state.
  for (const from of REVIEW_STATES) {
    for (const asked of REVIEW_STATES) {
      const moved = reviewLifecycle.spec.states[from].on![DECIDE[asked]];
      assert.equal(
        (moved! as { to?: string }).to,
        asked,
        `${from} -> ${asked}`,
      );
    }
  }
});

test("review: the column's CHECK lists exactly the lifecycle's states", () => {
  const source = readFileSync(
    new URL("../src/workspace/migrations.ts", import.meta.url),
    "utf8",
  );
  const listed =
    /state\s+TEXT NOT NULL DEFAULT '(\w+)' CHECK \(state IN \(([^)]*)\)\)/.exec(
      source,
    );
  assert.ok(listed, "the reviews table declares its state");
  assert.equal(listed[1], reviewLifecycle.initial);
  assert.deepEqual(
    [...listed[2]!.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort(),
    [...REVIEW_STATES].sort(),
  );
});
