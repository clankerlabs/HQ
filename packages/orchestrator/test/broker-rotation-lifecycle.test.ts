import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import {
  brokerRotationEffects,
  brokerRotationLifecycle,
  brokerRotationRefusal,
  brokerRotationStateOf,
} from "../src/host/broker-rotation-lifecycle.js";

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
    expect(pairs).toBe(6);
  });

  it("reads the state from what the store holds: a previous that differs from the secret", () => {
    expect(brokerRotationStateOf(undefined, "a".repeat(64))).toBe("idle");
    expect(brokerRotationStateOf("", "a".repeat(64))).toBe("idle");
    expect(brokerRotationStateOf("b".repeat(64), "a".repeat(64))).toBe(
      "overlapping",
    );
    // A previous equal to the secret is what a run that died between its two writes leaves: gateway ignores
    // it, so it is no overlap, and `--overlap` may begin again.
    expect(brokerRotationStateOf("a".repeat(64), "a".repeat(64))).toBe("idle");
    // A previous with no secret beside it is not an overlap either (nothing signs under it).
    expect(brokerRotationStateOf("b".repeat(64), undefined)).toBe("idle");
  });

  it("names the effects, and the refusal of a second overlap", () => {
    expect(brokerRotationEffects("idle", "overlap")).toEqual([
      "write-previous",
    ]);
    expect(brokerRotationEffects("overlapping", "plain")).toEqual([
      "clear-previous",
    ]);
    expect(brokerRotationEffects("overlapping", "overlap")).toEqual([]);
    expect(brokerRotationRefusal("overlapping", "overlap")).toMatch(
      /finish the overlap first/,
    );
    expect(brokerRotationRefusal("idle", "overlap")).toBeUndefined();
  });
});
