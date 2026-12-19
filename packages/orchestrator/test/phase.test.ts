import { defineMachine } from "../src/machine/machine.js";
import { phase } from "../src/host/phase.js";

const two = defineMachine({
  name: "two",
  initial: "a",
  events: ["go", "back"],
  states: {
    a: { on: { go: { to: "b", effects: ["moved"] } } },
    b: { on: { back: { to: "a" } } },
  },
});

describe("a run of a machine", () => {
  it("starts at the initial state, or at the one it is given", () => {
    expect(phase(two).state).toBe("a");
    expect(phase(two, "b").state).toBe("b");
  });

  it("moves on an event and returns the effects the machine names", () => {
    const run = phase(two);
    expect(run.fire("go")).toEqual(["moved"]);
    expect(run.state).toBe("b");
    expect(run.fire("back")).toEqual([]);
    expect(run.state).toBe("a");
  });

  it("throws on a refused event, naming the machine, the event, the state and the reason, and stays", () => {
    const run = phase(two);
    expect(() => run.fire("back")).toThrow(
      "two: back is not legal in a (no-transition)",
    );
    expect(run.state).toBe("a");
  });
});
