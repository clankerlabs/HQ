// test/edit-lifecycle.test.ts -- every (state, event) pair of editing a message is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate, transition } from "@clankerlabs/common/core/lifecycle";
import { edit } from "../src/chat/edit-lifecycle.ts";

const no = { refused: true } as const;

test("the edit lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(edit, {
    editing: {
      save: { to: "saving", effects: ["send-edit"] },
      saved: no,
      save_failed: no,
      typed: { to: "editing" },
      cancel: { to: "closed" },
    },
    saving: {
      save: no, // busy: Enter twice is one edit
      saved: { to: "closed" },
      save_failed: { to: "failed", effects: ["show-error"] },
      typed: no,
      cancel: no, // the edit is on its way
    },
    failed: {
      save: { to: "saving", effects: ["send-edit"] },
      saved: no,
      save_failed: no,
      typed: { to: "editing" },
      cancel: { to: "closed" },
    },
    closed: {
      save: no,
      saved: no,
      save_failed: no,
      typed: no,
      cancel: no,
    },
  });
  assert.equal(pairs, enumerate(edit).length);
});

/** The state after one event; the move must be allowed. */
function after(state: string, event: string): string {
  const r = transition(edit, state, event);
  assert.ok(r.ok, `${state} on ${event}`);
  return r.state;
}

test("a failed save keeps the box open: only the person closes it", () => {
  let s = "editing";
  for (const e of ["save", "save_failed"]) s = after(s, e);
  assert.equal(s, "failed");
  assert.equal(after(s, "save"), "saving", "and they may try again");
  assert.equal(after(s, "cancel"), "closed");
});
