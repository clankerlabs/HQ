// test/submit-lifecycle.test.ts -- every (state, event) pair of sending one thing is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import { submission } from "../src/app/submit-lifecycle.ts";

const no = { refused: true } as const;

test("the submission lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(submission, {
    idle: {
      submit: { to: "sending" },
      succeeded: no,
      refused: no,
      edited: { to: "idle" },
    },
    sending: {
      submit: no, // two presses are one request
      succeeded: { to: "done" },
      refused: { to: "failed", effects: ["show-error"] },
      edited: no,
    },
    failed: {
      submit: { to: "sending" },
      succeeded: no,
      refused: no,
      edited: { to: "idle" },
    },
    done: {
      submit: { to: "sending" },
      succeeded: no,
      refused: no,
      edited: { to: "idle" },
    },
  });
  assert.equal(pairs, enumerate(submission).length);
});
