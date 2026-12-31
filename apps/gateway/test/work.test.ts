// What an agent does, as the workspace keeps it (src/workspace/activity.ts):
// bounded, reshaped, nothing else carried.
import test from "node:test";
import assert from "node:assert/strict";
import { Refused } from "../src/shared/http.ts";
import { ACTIVITY_MAX, activityOf } from "../src/workspace/activity.ts";

test("activity: a known kind, a place (never empty), the last steps, control characters gone", () => {
  assert.throws(() => activityOf({ kind: "run.deleted" }), Refused);
  const a = activityOf({
    kind: "run.finished",
    steps: Array.from({ length: ACTIVITY_MAX.steps + 3 }, (_, i) => ({
      title: `step ${i}\u0007`,
      status: i ? "done" : "failed",
    })),
    files: ["api/a.js", { path: "api/b.js" }, ""],
    state: "weird",
    body: "the conversation is never carried",
  });
  assert.equal(a.where, "a direct message");
  assert.equal(a.state, "done");
  assert.equal(a.steps.length, ACTIVITY_MAX.steps);
  assert.equal(a.steps.at(-1)!.title, `step ${ACTIVITY_MAX.steps + 2}`);
  assert.deepEqual(a.files, ["api/a.js", "api/b.js"]);
  assert.equal(
    activityOf({
      kind: "run.finished",
      files: ["x".repeat(ACTIVITY_MAX.path + 9)],
    }).files[0]!.length,
    ACTIVITY_MAX.path,
  );
  assert.equal("body" in a, false);
  assert.equal(activityOf({ kind: "run.started" }).state, "running");
});

test("activity: what a run cost and changed rides along -- tokens only when a harness reports them", () => {
  const a = activityOf({
    kind: "run.finished",
    added: 12,
    removed: "3",
    usage: { input: 1500, output: 200 },
    error: "e".repeat(500),
  });
  assert.deepEqual(
    [a.added, a.removed, a.tokens],
    [12, 0, { input: 1500, output: 200 }],
  );
  assert.equal(
    "model" in a,
    false,
    "nothing reads a model, so none is carried",
  );
  assert.equal(a.error!.length, ACTIVITY_MAX.error);
  const none = activityOf({
    kind: "run.finished",
    usage: { input: 0, output: 0 },
  });
  assert.deepEqual([none.added, none.tokens, none.error], [0, null, null]);
  assert.equal(
    activityOf({ kind: "run.finished", usage: "lots" }).tokens,
    null,
  );
});
