import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import type { ExportedResource, StackHandle } from "../src/host/deps.ts";
import type { Step } from "../src/host/dns-gate.ts";
import {
  stageApplyLifecycle,
  stageRemoveLifecycle,
} from "../src/runtime/stage-lifecycle.ts";
import { applyStack, removeStack } from "../src/runtime/stage-run.ts";

const no = { refused: "no-transition" } as const;

describe("the stage apply lifecycle", () => {
  const none = { read: no, sync: no, preview: no, apply: no } as const;

  it("decides every pair", () => {
    const decided = expectTable(stageApplyLifecycle, {
      opened: { ...none, read: { to: "read" } },
      read: {
        ...none,
        sync: [
          { to: "current", effects: ["refresh"], ctx: { held: true } },
          { to: "current", ctx: { held: false } },
        ],
      },
      // A preview before the read-back would report a resource removed by hand as unchanged.
      current: { ...none, preview: { to: "previewed" } },
      previewed: {
        ...none,
        apply: [
          { to: "applied", effects: ["up"], ctx: { changes: 2 } },
          { to: "unchanged", ctx: { changes: 0 } },
        ],
      },
      applied: none,
      unchanged: none,
    });
    assert.equal(decided, 6 * 4);
  });
});

describe("the stage remove lifecycle", () => {
  const none = {
    read: no,
    list: no,
    decide: no,
    narrow: no,
    finish: no,
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(stageRemoveLifecycle, {
      requested: { ...none, read: { to: "read" } },
      read: { ...none, list: { to: "listed" } },
      listed: {
        ...none,
        // A dry run wins over everything else, then an empty stage, then the way the removal goes.
        decide: [
          {
            to: "previewed",
            ctx: { dryRun: true, nothing: true, narrow: true },
          },
          { to: "nothing", ctx: { nothing: true, narrow: true } },
          { to: "narrowing", ctx: { narrow: true } },
          { to: "destroying", ctx: {} },
        ],
      },
      previewed: none,
      nothing: none,
      narrowing: {
        ...none,
        narrow: { to: "narrowed", effects: ["apply-narrowed"] },
      },
      narrowed: {
        ...none,
        finish: [
          { to: "removed", effects: ["destroy"], ctx: { destroy: true } },
          { to: "kept", ctx: { destroy: false } },
        ],
      },
      destroying: {
        ...none,
        finish: { to: "removed", effects: ["destroy"] },
      },
      removed: none,
      kept: none,
    });
    assert.equal(decided, 10 * 5);
  });
});

const res = (type: string, name: string): ExportedResource => ({
  type,
  urn: `urn:pulumi:s::p::${type}::${name}`,
});

/** A stack that records what was asked of it, in order. */
function fakeStack(
  held: ExportedResource[],
  steps: Step[] = [],
): { stack: StackHandle; calls: string[] } {
  const calls: string[] = [];
  const stack: StackHandle = {
    preview: async () => {
      calls.push("preview");
      return { steps, summary: {} };
    },
    up: async () => {
      calls.push("up");
      return {};
    },
    refresh: async () => {
      calls.push("refresh");
    },
    destroy: async () => {
      calls.push("destroy");
      return { steps: [] };
    },
    outputs: async () => ({}),
    export: async () => {
      calls.push("export");
      return { resources: held };
    },
  };
  return { stack, calls };
}

describe("walking an apply", () => {
  const change: Step = ["create", "t:T", "urn::x"];

  it("reads a held stage back before it previews, and applies a change", async () => {
    const t = fakeStack([res("t:T", "a")], [change]);
    const told: number[] = [];
    assert.deepEqual(await applyStack(t.stack, (s) => told.push(s.length)), [
      change,
    ]);
    assert.deepEqual(t.calls, ["export", "refresh", "preview", "up"]);
    assert.deepEqual(told, [1]);
  });

  it("a new stage has nothing to refresh, and no change is no apply", async () => {
    const fresh = fakeStack([], [change]);
    await applyStack(fresh.stack, () => {});
    assert.deepEqual(fresh.calls, ["export", "preview", "up"]);
    const same = fakeStack([res("t:T", "a")], []);
    await applyStack(same.stack, () => {});
    assert.deepEqual(same.calls, ["export", "refresh", "preview"]);
  });
});

describe("walking a removal", () => {
  const held = [res("t:Claim", "home"), res("t:Pod", "app")];
  const steps = (r: readonly ExportedResource[]): Step[] =>
    r.map((x): Step => ["delete", x.type, x.urn]);
  const base = (stack: StackHandle) => ({
    stack,
    steps,
    dryRun: false,
    nothing: (s: readonly Step[]) => s.length === 0,
    destroy: true,
  });

  it("a dry run lists and changes nothing", async () => {
    const t = fakeStack(held);
    const r = await removeStack({ ...base(t.stack), dryRun: true });
    assert.equal(r.ended, "previewed");
    assert.equal(r.steps.length, 2);
    assert.deepEqual(t.calls, ["export"]);
  });

  it("an empty stage has nothing to remove", async () => {
    const t = fakeStack([]);
    assert.equal((await removeStack(base(t.stack))).ended, "nothing");
    assert.deepEqual(t.calls, ["export"]);
  });

  it("a stage with no narrowing is removed as it is held", async () => {
    const t = fakeStack(held);
    assert.equal((await removeStack(base(t.stack))).ended, "removed");
    assert.deepEqual(t.calls, ["export", "destroy"]);
  });

  it("a narrowing is applied before the stage is removed, on the narrowed stack", async () => {
    const t = fakeStack(held);
    const narrowed = fakeStack(held);
    const order: string[] = [];
    const r = await removeStack({
      ...base(t.stack),
      narrow: async () => {
        order.push("narrow");
        await narrowed.stack.up();
        return narrowed.stack;
      },
    });
    assert.equal(r.ended, "removed");
    assert.deepEqual(order, ["narrow"]);
    assert.deepEqual(narrowed.calls, ["up", "destroy"]);
    assert.deepEqual(t.calls, ["export"]);
  });

  it("a narrowing that keeps the stage leaves it, holding what is kept", async () => {
    const t = fakeStack(held);
    const narrowed = fakeStack(held);
    const r = await removeStack({
      ...base(t.stack),
      destroy: false,
      narrow: async () => {
        await narrowed.stack.up();
        return narrowed.stack;
      },
    });
    assert.equal(r.ended, "kept");
    assert.deepEqual(narrowed.calls, ["up"]);
  });

  it("a narrowing that fails ends the removal before the stage is removed", async () => {
    const t = fakeStack(held);
    await assert.rejects(
      removeStack({
        ...base(t.stack),
        narrow: async () => {
          throw new Error("the apply failed");
        },
      }),
      { message: /the apply failed/ },
    );
    assert.deepEqual(t.calls, ["export"]);
  });
});
