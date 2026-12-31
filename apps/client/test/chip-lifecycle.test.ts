// test/chip-lifecycle.test.ts -- every (state, event) pair of a composer file chip is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import { chip } from "../src/composer/chip-lifecycle.ts";

const no = { refused: true } as const;

test("the chip lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(chip, {
    uploading: {
      uploaded: { to: "ready" },
      failed: { to: "failed" },
      retry: no, // already going
      remove: { to: "removed", effects: ["revoke-preview"] },
    },
    ready: {
      uploaded: no,
      failed: no,
      retry: no,
      remove: { to: "removed", effects: ["revoke-preview"] },
    },
    failed: {
      uploaded: no,
      failed: no,
      retry: { to: "uploading", effects: ["upload"] },
      remove: { to: "removed", effects: ["revoke-preview"] },
    },
    removed: {
      uploaded: no, // a late answer for a chip the person removed cannot bring it back
      failed: no,
      retry: no,
      remove: no,
    },
  });
  assert.equal(pairs, enumerate(chip).length);
});
