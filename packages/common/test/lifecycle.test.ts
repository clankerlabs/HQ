import {
  LifecycleSpecError,
  defineLifecycle,
  enumerate,
  transition,
  type LifecycleSpec,
} from "../src/core/index.js";
import { expectTable } from "../src/core/lifecycle-test.js";

const lamp = {
  name: "lamp",
  initial: "off",
  events: ["press", "break", "fix"],
  states: {
    off: {
      on: {
        press: { to: "on", effects: ["light"] },
        break: { to: "dead" },
      },
    },
    on: {
      on: {
        press: { to: "off", effects: ["dark"] },
        break: { to: "dead" },
      },
    },
    dead: { terminal: true },
  },
} as const satisfies LifecycleSpec;

const problemsOf = (spec: unknown): readonly string[] => {
  try {
    defineLifecycle(spec as LifecycleSpec);
  } catch (e) {
    expect(e).toBeInstanceOf(LifecycleSpecError);
    return (e as LifecycleSpecError).problems;
  }
  throw new Error("expected defineLifecycle to throw");
};

describe("defineLifecycle validates the spec", () => {
  it("accepts a sound spec", () => {
    const m = defineLifecycle(lamp);
    expect(m.name).toBe("lamp");
    expect(m.initial).toBe("off");
    expect(m.stateNames).toEqual(["off", "on", "dead"]);
    expect(m.terminalStates).toEqual(["dead"]);
  });

  it("rejects a dangling target", () => {
    const p = problemsOf({
      ...lamp,
      states: { ...lamp.states, off: { on: { press: { to: "nowhere" } } } },
    });
    expect(p).toContain("off on press: target nowhere does not exist");
  });

  it("rejects an initial state that does not exist", () => {
    expect(problemsOf({ ...lamp, initial: "missing" })).toContain(
      "initial state missing does not exist",
    );
  });

  it("rejects a stuck non-terminal state, and one that only loops on itself", () => {
    const stuck = problemsOf({
      ...lamp,
      states: { ...lamp.states, on: {} },
    });
    expect(stuck.join("\n")).toMatch(/non-terminal state on has no exit/);
    const loop = problemsOf({
      ...lamp,
      states: { ...lamp.states, on: { on: { press: { to: "on" } } } },
    });
    expect(loop.join("\n")).toMatch(/non-terminal state on has no exit/);
  });

  it("rejects an unknown event and a duplicate event", () => {
    expect(
      problemsOf({
        ...lamp,
        states: { ...lamp.states, off: { on: { explode: { to: "dead" } } } },
      }),
    ).toContain("state off answers unknown event explode");
    expect(
      problemsOf({ ...lamp, events: ["press", "press", "break"] }),
    ).toContain("duplicate event press");
  });

  it("rejects a terminal state that has a way out", () => {
    expect(
      problemsOf({
        ...lamp,
        states: {
          ...lamp.states,
          dead: { terminal: true, on: { fix: { to: "off" } } },
        },
      }),
    ).toContain("terminal state dead must not have transitions");
  });

  it("rejects an unguarded alternative that is not last, a non-function guard, bad effects", () => {
    const p = problemsOf({
      ...lamp,
      states: {
        ...lamp.states,
        off: {
          on: {
            press: [{ to: "on" }, { to: "dead", guard: () => true }],
            break: { to: "dead", guard: "yes", effects: [1] },
          },
        },
      },
    });
    expect(p).toContain(
      "off on press[0]: an unguarded alternative must be the last",
    );
    expect(p).toContain("off on break: guard must be a function");
    expect(p).toContain("off on break: effects must be a list of names");
  });

  it("reports every problem at once, and refuses garbage", () => {
    const p = problemsOf({
      name: "",
      initial: "x",
      events: ["a"],
      states: { y: { on: { b: { to: "z" } } } },
    });
    expect(p.length).toBeGreaterThanOrEqual(4);
    expect(() => defineLifecycle(null as unknown as LifecycleSpec)).toThrow(
      LifecycleSpecError,
    );
  });

  it("does not take a prototype property for a state", () => {
    expect(problemsOf({ ...lamp, initial: "constructor" })).toContain(
      "initial state constructor does not exist",
    );
  });
});

describe("step", () => {
  const m = defineLifecycle(lamp);

  it("moves and reports the effects, as a copy", () => {
    const r = transition(m, "off", "press");
    expect(r).toEqual({ ok: true, state: "on", effects: ["light"] });
    if (r.ok) (r.effects as string[]).push("tampered");
    expect(transition(m, "off", "press")).toEqual({
      ok: true,
      state: "on",
      effects: ["light"],
    });
  });

  it("refuses with a reason, never throwing", () => {
    expect(transition(m, "dead", "press")).toMatchObject({
      ok: false,
      reason: "no-transition",
    });
    expect(transition(m, "off", "fix")).toMatchObject({
      ok: false,
      reason: "no-transition",
    });
    expect(transition(m, "gone", "press")).toMatchObject({
      ok: false,
      reason: "unknown-state",
    });
    expect(transition(m, "off", "explode")).toMatchObject({
      ok: false,
      reason: "unknown-event",
    });
    for (const hostile of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "",
    ]) {
      expect(() => transition(m, hostile, "press")).not.toThrow();
      expect(() => transition(m, "off", hostile)).not.toThrow();
      expect(transition(m, hostile, "press").ok).toBe(false);
      expect(transition(m, "off", hostile).ok).toBe(false);
    }
    expect(() =>
      transition(m, undefined as unknown as string, null as unknown as string),
    ).not.toThrow();
    expect(transition(m, undefined as unknown as string, "press").ok).toBe(
      false,
    );
  });

  it("a guard that throws, or is not exactly true, is a refusal", () => {
    const g = defineLifecycle({
      name: "guarded",
      initial: "a",
      events: ["go"],
      states: {
        a: {
          on: {
            go: [
              {
                to: "b",
                guard: (ctx: { n: number }) => {
                  if (ctx.n < 0) throw new Error("boom");
                  return ctx.n > 0;
                },
              },
              { to: "c" },
            ],
          },
        },
        b: { terminal: true },
        c: { terminal: true },
      },
    });
    expect(transition(g, "a", "go", { n: 1 })).toMatchObject({
      ok: true,
      state: "b",
    });
    // a guard that says no falls to the next alternative
    expect(transition(g, "a", "go", { n: 0 })).toMatchObject({
      ok: true,
      state: "c",
    });
    // a throwing guard refuses outright, it does not fall through
    expect(transition(g, "a", "go", { n: -1 })).toEqual({
      ok: false,
      reason: "guard-threw",
      detail: "boom",
    });
    // no context at all: the guard throws on `ctx.n`, still a refusal
    expect(() => transition(g, "a", "go")).not.toThrow();
    expect(transition(g, "a", "go")).toMatchObject({
      ok: false,
      reason: "guard-threw",
    });

    const truthy = defineLifecycle({
      name: "truthy",
      initial: "a",
      events: ["go"],
      states: {
        a: {
          on: { go: { to: "b", guard: (() => 1) as unknown as () => boolean } },
        },
        b: { terminal: true },
      },
    });
    expect(transition(truthy, "a", "go")).toMatchObject({
      ok: false,
      reason: "guard-refused",
    });
  });
});

describe("enumerate", () => {
  it("lists every (state, event) pair once, state-major", () => {
    const m = defineLifecycle(lamp);
    const pairs = enumerate(m);
    expect(pairs).toHaveLength(m.stateNames.length * m.events.length);
    expect(new Set(pairs.map((p) => `${p.state}/${p.event}`)).size).toBe(9);
    expect(pairs[0]).toEqual({ state: "off", event: "press" });
    expect(pairs[8]).toEqual({ state: "dead", event: "fix" });
  });
});

describe("expectTable", () => {
  const m = defineLifecycle(lamp);
  const full = {
    off: {
      press: { to: "on", effects: ["light"] },
      break: { to: "dead" },
      fix: { refused: "no-transition" },
    },
    on: {
      press: { to: "off", effects: ["dark"] },
      break: { to: "dead" },
      fix: { refused: true },
    },
    dead: {
      press: { refused: true },
      break: { refused: true },
      fix: { refused: "no-transition" },
    },
  } as const;

  it("passes on a complete, correct table and counts the pairs", () => {
    expect(expectTable(m, full)).toBe(9);
  });

  it("fails when a pair is missing", () => {
    const { fix: _fix, ...off } = full.off;
    void _fix;
    expect(() => expectTable(m, { ...full, off })).toThrow(
      /missing outcome for off on fix/,
    );
    const { dead: _dead, ...rest } = full;
    void _dead;
    expect(() => expectTable(m, rest)).toThrow(
      /missing outcome for dead on press/,
    );
  });

  it("fails on a wrong target, wrong effects, a wrong refusal and a move expected as refusal", () => {
    expect(() =>
      expectTable(m, {
        ...full,
        off: { ...full.off, press: { to: "dead", effects: ["light"] } },
      }),
    ).toThrow(/off on press: expected a move to dead, got on/);
    expect(() =>
      expectTable(m, { ...full, off: { ...full.off, press: { to: "on" } } }),
    ).toThrow(/expected effects \[\], got \["light"\]/);
    expect(() =>
      expectTable(m, {
        ...full,
        off: { ...full.off, fix: { refused: "guard-refused" } },
      }),
    ).toThrow(/expected refusal guard-refused, got no-transition/);
    expect(() =>
      expectTable(m, {
        ...full,
        off: { ...full.off, press: { refused: true } },
      }),
    ).toThrow(/expected a refusal, got a move to on/);
    expect(() =>
      expectTable(m, { ...full, off: { ...full.off, fix: { to: "on" } } }),
    ).toThrow(/expected a move to on, got refusal no-transition/);
  });

  it("fails on a row naming a state or an event the lifecycle does not have", () => {
    expect(() =>
      expectTable(m, { ...full, ghost: { press: { refused: true } } } as never),
    ).toThrow(/unknown state ghost/);
    expect(() =>
      expectTable(m, {
        ...full,
        off: { ...full.off, explode: { refused: true } },
      } as never),
    ).toThrow(/unknown event explode/);
  });

  it("checks guarded alternatives row by row with their own context", () => {
    const g = defineLifecycle({
      name: "gate",
      initial: "closed",
      events: ["open"],
      states: {
        closed: {
          on: {
            open: [{ to: "opened", guard: (c: { key: boolean }) => c.key }],
          },
        },
        opened: { terminal: true },
      },
    });
    expect(
      expectTable(g, {
        closed: {
          open: [
            { to: "opened", ctx: { key: true } },
            { refused: "guard-refused", ctx: { key: false } },
          ],
        },
        opened: { open: { refused: "no-transition" } },
      }),
    ).toBe(2);
  });
});
