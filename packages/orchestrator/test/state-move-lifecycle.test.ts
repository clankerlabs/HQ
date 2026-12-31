import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { stateMoveLifecycle } from "../src/state/move-lifecycle.ts";
import { phase } from "../src/host/phase.ts";

/** Every (state, event) pair of the state move lifecycle is decided here. */
describe("the state move lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    plan: no,
    prepare: no,
    read: no,
    write: no,
    verify: no,
    switch: no,
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(stateMoveLifecycle, {
      requested: { ...none, plan: { to: "planned" } },
      planned: { ...none, prepare: { to: "prepared" } },
      prepared: { ...none, read: { to: "read" } },
      read: { ...none, write: { to: "written", effects: ["write-objects"] } },
      written: { ...none, verify: { to: "verified" } },
      verified: {
        ...none,
        switch: { to: "switched", effects: ["rewrite-spec"] },
      },
      switched: { ...none },
    });
    assert.equal(decided, 42);
  });

  it("walks the steps in order to switched", () => {
    const run = phase(stateMoveLifecycle);
    for (const e of [
      "plan",
      "prepare",
      "read",
      "write",
      "verify",
      "switch",
    ] as const)
      run.fire(e);
    assert.equal(run.state, "switched");
  });

  it("refuses to rewrite the spec before the copy was written and read back", () => {
    const run = phase(stateMoveLifecycle);
    for (const e of ["plan", "prepare", "read", "write"] as const) run.fire(e);
    assert.throws(() => run.fire("switch"), {
      message: /state_move: switch is not legal in written \(no-transition\)/,
    });
  });

  it("refuses to write the target before the source was read", () => {
    const run = phase(stateMoveLifecycle);
    run.fire("plan");
    run.fire("prepare");
    assert.throws(() => run.fire("write"), {
      message: /state_move: write is not legal in prepared \(no-transition\)/,
    });
  });

  it("is over once the spec names the target: nothing moves it again", () => {
    const run = phase(stateMoveLifecycle, "switched");
    assert.throws(() => run.fire("plan"), {
      message: /plan is not legal in switched/,
    });
  });
});
