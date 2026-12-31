import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import {
  LifecycleSpecError,
  defineLifecycle,
  enumerate,
  transition,
  type LifecycleSpec,
} from "../src/core/index.ts";
import { expectTable } from "../src/core/lifecycle-test.ts";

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
    assert.ok(e instanceof LifecycleSpecError);
    return (e as LifecycleSpecError).problems;
  }
  throw new Error("expected defineLifecycle to throw");
};

describe("defineLifecycle validates the spec", () => {
  it("accepts a sound spec", () => {
    const m = defineLifecycle(lamp);
    assert.equal(m.name, "lamp");
    assert.equal(m.initial, "off");
    assert.deepEqual(m.stateNames, ["off", "on", "dead"]);
    assert.deepEqual(m.terminalStates, ["dead"]);
  });

  it("rejects a dangling target", () => {
    const p = problemsOf({
      ...lamp,
      states: { ...lamp.states, off: { on: { press: { to: "nowhere" } } } },
    });
    assert.ok(p.includes("off on press: target nowhere does not exist"));
  });

  it("rejects an initial state that does not exist", () => {
    assert.ok(
      problemsOf({ ...lamp, initial: "missing" }).includes(
        "initial state missing does not exist",
      ),
    );
  });

  it("rejects a stuck non-terminal state, and one that only loops on itself", () => {
    const stuck = problemsOf({
      ...lamp,
      states: { ...lamp.states, on: {} },
    });
    assert.match(stuck.join("\n"), /non-terminal state on has no exit/);
    const loop = problemsOf({
      ...lamp,
      states: { ...lamp.states, on: { on: { press: { to: "on" } } } },
    });
    assert.match(loop.join("\n"), /non-terminal state on has no exit/);
  });

  it("rejects an unknown event and a duplicate event", () => {
    assert.ok(
      problemsOf({
        ...lamp,
        states: { ...lamp.states, off: { on: { explode: { to: "dead" } } } },
      }).includes("state off answers unknown event explode"),
    );
    assert.ok(
      problemsOf({ ...lamp, events: ["press", "press", "break"] }).includes(
        "duplicate event press",
      ),
    );
  });

  it("rejects a terminal state that has a way out", () => {
    assert.ok(
      problemsOf({
        ...lamp,
        states: {
          ...lamp.states,
          dead: { terminal: true, on: { fix: { to: "off" } } },
        },
      }).includes("terminal state dead must not have transitions"),
    );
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
    assert.ok(
      p.includes("off on press[0]: an unguarded alternative must be the last"),
    );
    assert.ok(p.includes("off on break: guard must be a function"));
    assert.ok(p.includes("off on break: effects must be a list of names"));
  });

  it("reports every problem at once, and refuses garbage", () => {
    const p = problemsOf({
      name: "",
      initial: "x",
      events: ["a"],
      states: { y: { on: { b: { to: "z" } } } },
    });
    assert.ok(p.length >= 4);
    assert.throws(
      () => defineLifecycle(null as unknown as LifecycleSpec),
      LifecycleSpecError,
    );
  });

  it("does not take a prototype property for a state", () => {
    assert.ok(
      problemsOf({ ...lamp, initial: "constructor" }).includes(
        "initial state constructor does not exist",
      ),
    );
  });
});

describe("step", () => {
  const m = defineLifecycle(lamp);

  it("moves and reports the effects, as a copy", () => {
    const r = transition(m, "off", "press");
    assert.deepEqual(r, { ok: true, state: "on", effects: ["light"] });
    if (r.ok) (r.effects as string[]).push("tampered");
    assert.deepEqual(transition(m, "off", "press"), {
      ok: true,
      state: "on",
      effects: ["light"],
    });
  });

  it("refuses with a reason, never throwing", () => {
    assertParts(transition(m, "dead", "press"), {
      ok: false,
      reason: "no-transition",
    });
    assertParts(transition(m, "off", "fix"), {
      ok: false,
      reason: "no-transition",
    });
    assertParts(transition(m, "gone", "press"), {
      ok: false,
      reason: "unknown-state",
    });
    assertParts(transition(m, "off", "explode"), {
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
      assert.doesNotThrow(() => transition(m, hostile, "press"));
      assert.doesNotThrow(() => transition(m, "off", hostile));
      assert.equal(transition(m, hostile, "press").ok, false);
      assert.equal(transition(m, "off", hostile).ok, false);
    }
    assert.doesNotThrow(() =>
      transition(m, undefined as unknown as string, null as unknown as string),
    );
    assert.equal(
      transition(m, undefined as unknown as string, "press").ok,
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
    assertParts(transition(g, "a", "go", { n: 1 }), {
      ok: true,
      state: "b",
    });
    // a guard that says no falls to the next alternative
    assertParts(transition(g, "a", "go", { n: 0 }), {
      ok: true,
      state: "c",
    });
    // a throwing guard refuses outright, it does not fall through
    assert.deepEqual(transition(g, "a", "go", { n: -1 }), {
      ok: false,
      reason: "guard-threw",
      detail: "boom",
    });
    // no context at all: the guard throws on `ctx.n`, still a refusal
    assert.doesNotThrow(() => transition(g, "a", "go"));
    assertParts(transition(g, "a", "go"), {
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
    assertParts(transition(truthy, "a", "go"), {
      ok: false,
      reason: "guard-refused",
    });
  });
});

describe("enumerate", () => {
  it("lists every (state, event) pair once, state-major", () => {
    const m = defineLifecycle(lamp);
    const pairs = enumerate(m);
    assert.equal(pairs.length, m.stateNames.length * m.events.length);
    assert.equal(new Set(pairs.map((p) => `${p.state}/${p.event}`)).size, 9);
    assert.deepEqual(pairs[0], { state: "off", event: "press" });
    assert.deepEqual(pairs[8], { state: "dead", event: "fix" });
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
    assert.equal(expectTable(m, full), 9);
  });

  it("fails when a pair is missing", () => {
    const { fix: _fix, ...off } = full.off;
    void _fix;
    assert.throws(() => expectTable(m, { ...full, off }), {
      message: /missing outcome for off on fix/,
    });
    const { dead: _dead, ...rest } = full;
    void _dead;
    assert.throws(() => expectTable(m, rest), {
      message: /missing outcome for dead on press/,
    });
  });

  it("fails on a wrong target, wrong effects, a wrong refusal and a move expected as refusal", () => {
    assert.throws(
      () =>
        expectTable(m, {
          ...full,
          off: { ...full.off, press: { to: "dead", effects: ["light"] } },
        }),
      { message: /off on press: expected a move to dead, got on/ },
    );
    assert.throws(
      () =>
        expectTable(m, { ...full, off: { ...full.off, press: { to: "on" } } }),
      { message: /expected effects \[\], got \["light"\]/ },
    );
    assert.throws(
      () =>
        expectTable(m, {
          ...full,
          off: { ...full.off, fix: { refused: "guard-refused" } },
        }),
      { message: /expected refusal guard-refused, got no-transition/ },
    );
    assert.throws(
      () =>
        expectTable(m, {
          ...full,
          off: { ...full.off, press: { refused: true } },
        }),
      { message: /expected a refusal, got a move to on/ },
    );
    assert.throws(
      () =>
        expectTable(m, { ...full, off: { ...full.off, fix: { to: "on" } } }),
      { message: /expected a move to on, got refusal no-transition/ },
    );
  });

  it("fails on a row naming a state or an event the lifecycle does not have", () => {
    assert.throws(
      () =>
        expectTable(m, {
          ...full,
          ghost: { press: { refused: true } },
        } as never),
      { message: /unknown state ghost/ },
    );
    assert.throws(
      () =>
        expectTable(m, {
          ...full,
          off: { ...full.off, explode: { refused: true } },
        } as never),
      { message: /unknown event explode/ },
    );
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
    assert.equal(
      expectTable(g, {
        closed: {
          open: [
            { to: "opened", ctx: { key: true } },
            { refused: "guard-refused", ctx: { key: false } },
          ],
        },
        opened: { open: { refused: "no-transition" } },
      }),
      2,
    );
  });
});
