import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planDigest, planStepLine } from "../../src/infra/plan-digest.ts";
import type { DiffEvent } from "../../src/infra/driver.ts";

const urn = (type: string, name: string) =>
  `urn:pulumi:staging::shop::${type}::${name}`;

const step = (
  op: string,
  type: string,
  name: string,
  diffs?: string[] | null,
): DiffEvent => ({ op, type, urn: urn(type, name), diffs });

const who = { stage: "staging", app: "shop" };

const BASE: DiffEvent[] = [
  step("create", "cloudflare:index/r2Bucket:R2Bucket", "assets"),
  step("update", "cloudflare:index/workersScript:WorkersScript", "api", [
    "bindings",
    "compatibilityDate",
  ]),
];

describe("planDigest", () => {
  it("is 16 lowercase hex characters", () => {
    assert.match(planDigest(BASE, who), /^[0-9a-f]{16}$/);
  });

  it("is the same for the same steps", () => {
    assert.equal(planDigest(BASE, who), planDigest([...BASE], who));
  });

  it("does not depend on the order of a step's diff names", () => {
    const a = [step("update", "t:A", "x", ["b", "a"])];
    const b = [step("update", "t:A", "x", ["a", "b"])];
    assert.equal(planDigest(a, who), planDigest(b, who));
  });

  it("treats no diffs, null and an empty list alike", () => {
    const d = (diffs?: string[] | null) =>
      planDigest([step("create", "t:A", "x", diffs)], who);
    assert.equal(d(undefined), d(null));
    assert.equal(d(undefined), d([]));
  });

  it("depends on the order of the steps", () => {
    assert.notEqual(
      planDigest([...BASE].reverse(), who),
      planDigest(BASE, who),
    );
  });

  it("changes with the stage and the app", () => {
    const d = planDigest(BASE, who);
    assert.notEqual(planDigest(BASE, { ...who, stage: "production" }), d);
    assert.notEqual(planDigest(BASE, { ...who, app: "other" }), d);
  });

  it("changes with the op, the type, the name and a diff name", () => {
    const d = planDigest(BASE, who);
    const edit = (i: number, patch: Partial<DiffEvent>, name?: string) => {
      const next = BASE.map((e) => ({ ...e }));
      const base = next[i]!;
      next[i] = {
        ...base,
        ...patch,
        urn: name ? urn(base.type, name) : base.urn,
      };
      return planDigest(next, who);
    };
    assert.notEqual(edit(0, { op: "replace" }), d);
    assert.notEqual(edit(0, { type: "cloudflare:index/r2Bucket:Other" }), d);
    assert.notEqual(edit(0, {}, "assets2"), d);
    assert.notEqual(edit(1, { diffs: ["bindings"] }), d);
    assert.notEqual(edit(1, { diffs: ["bindings", "compatibilityFlags"] }), d);
  });

  it("changes when a step is added or removed", () => {
    const d = planDigest(BASE, who);
    assert.notEqual(planDigest(BASE.slice(0, 1), who), d);
    assert.notEqual(planDigest([...BASE, step("delete", "t:A", "z")], who), d);
  });

  it("holds no value: only the fields it names enter", () => {
    const withValues = BASE.map((e) => ({
      ...e,
      keys: ["token"],
      // a value-like extra field a binary might print
      inputs: { apiToken: "s3cret-value" },
      // the account id of the URN is not part of the logical name
      urn: e.urn.replace("urn:pulumi:staging", "urn:pulumi:acct-123/staging"),
    })) as DiffEvent[];
    assert.equal(planDigest(withValues, who), planDigest(BASE, who));
  });

  it("cannot be made to collide by moving a separator between fields", () => {
    const a = [step("update", "t:A", "a|b", ["c"])];
    const b = [step("update", "t:A", "a", ["b|c"])];
    assert.notEqual(planDigest(a, who), planDigest(b, who));
    const c = [step("update", "t:A", "a", ["b", "c"])];
    const d = [step("update", "t:A", "a", ["b,c"])];
    assert.notEqual(planDigest(c, who), planDigest(d, who));
    assert.notEqual(
      planDigest([step("op", "ty", "na")], { stage: "a", app: "bc" }),
      planDigest([step("op", "ty", "na")], { stage: "ab", app: "c" }),
    );
  });

  it("does not run steps into each other", () => {
    const one = [step("create", "t:A", "x", ["p"]), step("create", "t:B", "y")];
    const two = [step("create", "t:A", "x"), step("p", "create", "t:B")];
    assert.notEqual(planDigest(one, who), planDigest(two, who));
  });
});

describe("planStepLine", () => {
  it("names the op, the type and the logical name, and no value", () => {
    assert.equal(
      planStepLine(BASE[1]!),
      "update cloudflare:index/workersScript:WorkersScript api",
    );
  });
});
