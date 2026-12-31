import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  brokerRotationEffects,
  brokerRotationLifecycle,
  brokerRotationRefusal,
  brokerRotationStateOf,
} from "../src/host/broker-rotation-lifecycle.ts";

describe("the broker rotation lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const clear = { to: "idle", effects: ["clear-previous"] } as const;
    const pairs = expectTable(brokerRotationLifecycle, {
      idle: {
        overlap: { to: "overlapping", effects: ["write-previous"] },
        // Nothing to finish: a no-op, not an error (the verb says so).
        finish: { to: "idle" },
        // A plain rotation has no previous to drop.
        plain: { to: "idle" },
      },
      overlapping: {
        // A second overlap would overwrite the only previous key: every pod still on it would be locked out.
        overlap: { refused: "no-transition" },
        finish: clear,
        // A plain rotation ends the overlap too: the stale key must not outlive it.
        plain: clear,
      },
    });
    assert.equal(pairs, 6);
  });

  it("reads the state from what the store holds: a previous that differs from the secret", () => {
    assert.equal(brokerRotationStateOf(undefined, "a".repeat(64)), "idle");
    assert.equal(brokerRotationStateOf("", "a".repeat(64)), "idle");
    assert.equal(
      brokerRotationStateOf("b".repeat(64), "a".repeat(64)),
      "overlapping",
    );
    // A previous equal to the secret is what a run that died between its two writes leaves: gateway ignores
    // it, so it is no overlap, and `--overlap` may begin again.
    assert.equal(brokerRotationStateOf("a".repeat(64), "a".repeat(64)), "idle");
    // A previous with no secret beside it is not an overlap either (nothing signs under it).
    assert.equal(brokerRotationStateOf("b".repeat(64), undefined), "idle");
  });

  it("names the effects, and the refusal of a second overlap", () => {
    assert.deepEqual(brokerRotationEffects("idle", "overlap"), [
      "write-previous",
    ]);
    assert.deepEqual(brokerRotationEffects("overlapping", "plain"), [
      "clear-previous",
    ]);
    assert.deepEqual(brokerRotationEffects("overlapping", "overlap"), []);
    assert.match(
      brokerRotationRefusal("overlapping", "overlap")!,
      /finish the overlap first/,
    );
    assert.equal(brokerRotationRefusal("idle", "overlap"), undefined);
  });
});
