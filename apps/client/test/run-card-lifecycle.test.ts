import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";

import {
  runCard,
  askCard,
  runCardState,
  askCardState,
} from "../src/chat/run-card-lifecycle.ts";

const no = { refused: true } as const;
const to = <S extends string>(state: S) => ({ to: state });
// Every event a run card knows, refused: a terminal row.
const frozen = {
  label_done: no,
  label_failed: no,
  label_canceled: no,
  label_interrupted: no,
  stop_sent: no,
  went_quiet: no,
  heard_again: no,
  parts_gap: no,
  parts_loaded: no,
};

test("every (state, event) pair of a run card is decided", () => {
  const ends = {
    label_done: to("done"),
    label_failed: to("failed"),
    label_canceled: to("canceled"),
    label_interrupted: to("interrupted"),
  };
  const pairs = expectTable(runCard, {
    running: {
      ...frozen,
      ...ends,
      stop_sent: to("stopping"),
      went_quiet: to("stale"),
    },
    stopping: { ...frozen, ...ends, went_quiet: to("stale") },
    stale: { ...frozen, ...ends, heard_again: to("running") },
    done: { ...frozen, parts_gap: to("truncated") },
    truncated: { ...frozen, parts_loaded: to("done") },
    failed: frozen,
    canceled: frozen,
    interrupted: frozen,
  });
  assert.equal(pairs, 72);
});

test("every (state, event) pair of a question card is decided", () => {
  const frozenAsk = {
    not_mine: no,
    answer_posted: no,
    board_answered: no,
    board_expired: no,
    went_stale: no,
  };
  const pairs = expectTable(askCard, {
    pending: {
      not_mine: to("foreign"),
      answer_posted: to("answering"),
      board_answered: to("answered"),
      board_expired: to("expired"),
      went_stale: to("expired"),
    },
    answering: {
      ...frozenAsk,
      board_answered: to("answered"),
      board_expired: to("expired"),
      went_stale: to("expired"),
    },
    foreign: {
      ...frozenAsk,
      board_answered: to("answered"),
      board_expired: to("expired"),
      went_stale: to("expired"),
    },
    expired: { ...frozenAsk, board_answered: to("answered") },
    answered: frozenAsk,
  });
  assert.equal(pairs, 25);
});

test("a run card: the label, then what this browser sees of the agent and the parts", () => {
  assert.equal(runCardState({ label: "running" }), "running");
  assert.equal(runCardState({ label: "running", stopping: true }), "stopping");
  assert.equal(
    runCardState({ label: "running", quiet: true }),
    "stale",
    "working on the board, nobody there",
  );
  assert.equal(
    runCardState({ label: "running", stopping: true, quiet: true }),
    "stale",
    "a Stop nobody will read",
  );
  assert.equal(runCardState({ label: "done" }), "done");
  assert.equal(
    runCardState({ label: "done", quiet: true }),
    "done",
    "a finished run does not go stale",
  );
  assert.equal(runCardState({ label: "done", gap: true }), "truncated");
  assert.equal(runCardState({ label: "failed", gap: true }), "failed");
  assert.equal(
    runCardState({ label: "canceled", stopping: true }),
    "canceled",
    "the Stop was taken",
  );
  assert.equal(runCardState({ label: "cancelled" }), "canceled");
  assert.equal(runCardState({ label: "interrupted" }), "interrupted");
});

test("a label this app does not know is never drawn as working", () => {
  for (const label of ["paused", "", undefined, null, "RUNNING", 42])
    assert.equal(runCardState({ label }), "interrupted", String(label));
});

test("a question card: whose it is, what was posted, what the agent marked", () => {
  assert.equal(askCardState({ mine: true }), "pending");
  assert.equal(askCardState({ mine: false }), "foreign");
  assert.equal(askCardState({ mine: true, posted: true }), "answering");
  assert.equal(askCardState({ mine: true, stale: true }), "expired");
  assert.equal(
    askCardState({ mine: true, posted: true, stale: true }),
    "expired",
  );
  assert.equal(askCardState({ mine: true, answer: "allow" }), "answered");
  assert.equal(
    askCardState({ mine: false, answer: "deny" }),
    "answered",
    "what was decided is shown to everyone",
  );
  assert.equal(
    askCardState({ mine: true, answer: "allow", stale: true }),
    "answered",
    "a late answer still counts",
  );
  assert.equal(
    askCardState({ mine: true, answer: "expired" }),
    "expired",
    "the agent says nobody answered in time",
  );
  assert.equal(askCardState({ mine: false, stale: true }), "expired");
});
