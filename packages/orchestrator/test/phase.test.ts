import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";
import { phase } from "../src/host/phase.ts";

const two = defineLifecycle({
  name: "two",
  initial: "a",
  events: ["go", "back"],
  states: {
    a: { on: { go: { to: "b", effects: ["moved"] } } },
    b: { on: { back: { to: "a" } } },
  },
});

describe("a run of a lifecycle", () => {
  it("starts at the initial state, or at the one it is given", () => {
    assert.equal(phase(two).state, "a");
    assert.equal(phase(two, "b").state, "b");
  });

  it("moves on an event and returns the effects the lifecycle names", () => {
    const run = phase(two);
    assert.deepEqual(run.fire("go"), ["moved"]);
    assert.equal(run.state, "b");
    assert.deepEqual(run.fire("back"), []);
    assert.equal(run.state, "a");
  });

  it("throws on a refused event, naming the lifecycle, the event, the state and the reason, and stays", () => {
    const run = phase(two);
    assert.throws(() => run.fire("back"), {
      message: /two: back is not legal in a \(no-transition\)/,
    });
    assert.equal(run.state, "a");
  });
});
