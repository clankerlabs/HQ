import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { stateMove } from "../src/state/move-lifecycle.js";
import { phase } from "../src/host/phase.js";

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
    const decided = expectTable(stateMove, {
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
    expect(decided).toBe(42);
  });

  it("walks the steps in order to switched", () => {
    const run = phase(stateMove);
    for (const e of [
      "plan",
      "prepare",
      "read",
      "write",
      "verify",
      "switch",
    ] as const)
      run.fire(e);
    expect(run.state).toBe("switched");
  });

  it("refuses to rewrite the spec before the copy was written and read back", () => {
    const run = phase(stateMove);
    for (const e of ["plan", "prepare", "read", "write"] as const) run.fire(e);
    expect(() => run.fire("switch")).toThrow(
      "state_move: switch is not legal in written (no-transition)",
    );
  });

  it("refuses to write the target before the source was read", () => {
    const run = phase(stateMove);
    run.fire("plan");
    run.fire("prepare");
    expect(() => run.fire("write")).toThrow(
      "state_move: write is not legal in prepared (no-transition)",
    );
  });

  it("is over once the spec names the target: nothing moves it again", () => {
    const run = phase(stateMove, "switched");
    expect(() => run.fire("plan")).toThrow("plan is not legal in switched");
  });
});
