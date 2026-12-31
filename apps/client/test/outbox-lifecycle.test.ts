import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";

import { outbox, moveOf, classify } from "../src/chat/outbox-lifecycle.ts";

const no = { refused: true } as const;

test("every (state, event) pair of a pending send is decided", () => {
  const pairs = expectTable(outbox, {
    sending: {
      answered: { to: "landed" },
      refused: { to: "failed" },
      lost: { to: "unknown" },
      seen: { to: "landed" },
      retry: no, // already going: a second tap while it is in flight changes nothing
      discard: no, // cannot be taken back once the request is out
    },
    unknown: {
      answered: { to: "landed" }, // a late answer
      refused: { to: "failed" },
      lost: no,
      seen: { to: "landed" },
      retry: { to: "sending", effects: ["post"] },
      discard: { to: "discarded" },
    },
    failed: {
      answered: no,
      refused: no,
      lost: no,
      seen: { to: "landed" }, // it landed after all (the feed brought it)
      retry: { to: "sending", effects: ["post"] },
      discard: { to: "discarded" },
    },
    landed: {
      answered: no,
      refused: no,
      lost: no,
      seen: no,
      retry: no,
      discard: no,
    },
    discarded: {
      answered: no,
      refused: no,
      lost: no,
      seen: no,
      retry: no,
      discard: no,
    },
  });
  assert.equal(pairs, 30);
});

test("moveOf is the next state or null", () => {
  assert.equal(moveOf("sending", "lost"), "unknown");
  assert.equal(moveOf("sending", "discard"), null);
  assert.equal(moveOf("nonsense", "retry"), null);
});

test("a client error is a refusal; a timeout, a dropped connection and a server error leave it open", () => {
  assert.equal(classify({ status: 403 }), "refused");
  assert.equal(classify({ status: 409, code: "duplicate_id" }), "refused");
  assert.equal(classify({ status: 413 }), "refused");
  assert.equal(classify({ status: 0, code: "timeout" }), "lost");
  assert.equal(classify({ status: 0, code: "offline" }), "lost");
  assert.equal(classify({ status: 408 }), "lost");
  assert.equal(classify({ status: 429 }), "lost");
  assert.equal(classify({ status: 502 }), "lost");
  assert.equal(classify(new Error("boom")), "lost");
  assert.equal(classify(null), "lost");
});
