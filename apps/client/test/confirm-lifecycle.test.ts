// test/confirm-lifecycle.test.ts -- every (state, event) pair of an action that asks first is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import { confirmation } from "../src/app/confirm-lifecycle.ts";

const no = { refused: true } as const;

test("the confirmation lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(confirmation, {
    closed: {
      ask: { to: "asking" },
      cancel: no,
      confirm: no,
      done: no,
      refused: no,
    },
    asking: {
      ask: no,
      cancel: { to: "closed" },
      confirm: { to: "working" },
      done: no,
      refused: no,
    },
    working: {
      ask: no,
      cancel: no, // it is on its way
      confirm: no, // Yes twice is one request
      done: { to: "closed" },
      refused: { to: "failed", effects: ["show-error"] },
    },
    failed: {
      ask: no,
      cancel: { to: "closed" },
      confirm: { to: "working" },
      done: no,
      refused: no,
    },
  });
  assert.equal(pairs, enumerate(confirmation).length);
});
