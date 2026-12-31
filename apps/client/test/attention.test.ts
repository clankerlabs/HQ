import test from "node:test";
import assert from "node:assert/strict";
import { looking } from "../src/app/attention.ts";

test("looking: in front, focused and showing the timeline -- all three", () => {
  assert.equal(looking(), true);
  assert.equal(looking({ visibility: "hidden" }), false, "another tab");
  assert.equal(looking({ focused: false }), false, "another window");
  assert.equal(
    looking({ covered: true }),
    false,
    "a thread or info pane covers the timeline",
  );
});
