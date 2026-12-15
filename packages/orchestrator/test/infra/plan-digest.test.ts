import { planDigest, planStepLine } from "../../src/infra/plan-digest.js";
import type { DiffEvent } from "../../src/infra/driver.js";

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
    expect(planDigest(BASE, who)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is the same for the same steps", () => {
    expect(planDigest(BASE, who)).toBe(planDigest([...BASE], who));
  });

  it("does not depend on the order of a step's diff names", () => {
    const a = [step("update", "t:A", "x", ["b", "a"])];
    const b = [step("update", "t:A", "x", ["a", "b"])];
    expect(planDigest(a, who)).toBe(planDigest(b, who));
  });

  it("treats no diffs, null and an empty list alike", () => {
    const d = (diffs?: string[] | null) =>
      planDigest([step("create", "t:A", "x", diffs)], who);
    expect(d(undefined)).toBe(d(null));
    expect(d(undefined)).toBe(d([]));
  });

  it("depends on the order of the steps", () => {
    expect(planDigest([...BASE].reverse(), who)).not.toBe(
      planDigest(BASE, who),
    );
  });

  it("changes with the stage and the app", () => {
    const d = planDigest(BASE, who);
    expect(planDigest(BASE, { ...who, stage: "production" })).not.toBe(d);
    expect(planDigest(BASE, { ...who, app: "other" })).not.toBe(d);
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
    expect(edit(0, { op: "replace" })).not.toBe(d);
    expect(edit(0, { type: "cloudflare:index/r2Bucket:Other" })).not.toBe(d);
    expect(edit(0, {}, "assets2")).not.toBe(d);
    expect(edit(1, { diffs: ["bindings"] })).not.toBe(d);
    expect(edit(1, { diffs: ["bindings", "compatibilityFlags"] })).not.toBe(d);
  });

  it("changes when a step is added or removed", () => {
    const d = planDigest(BASE, who);
    expect(planDigest(BASE.slice(0, 1), who)).not.toBe(d);
    expect(planDigest([...BASE, step("delete", "t:A", "z")], who)).not.toBe(d);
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
    expect(planDigest(withValues, who)).toBe(planDigest(BASE, who));
  });

  it("cannot be made to collide by moving a separator between fields", () => {
    const a = [step("update", "t:A", "a|b", ["c"])];
    const b = [step("update", "t:A", "a", ["b|c"])];
    expect(planDigest(a, who)).not.toBe(planDigest(b, who));
    const c = [step("update", "t:A", "a", ["b", "c"])];
    const d = [step("update", "t:A", "a", ["b,c"])];
    expect(planDigest(c, who)).not.toBe(planDigest(d, who));
    expect(
      planDigest([step("op", "ty", "na")], { stage: "a", app: "bc" }),
    ).not.toBe(planDigest([step("op", "ty", "na")], { stage: "ab", app: "c" }));
  });

  it("does not run steps into each other", () => {
    const one = [step("create", "t:A", "x", ["p"]), step("create", "t:B", "y")];
    const two = [step("create", "t:A", "x"), step("p", "create", "t:B")];
    expect(planDigest(one, who)).not.toBe(planDigest(two, who));
  });
});

describe("planStepLine", () => {
  it("names the op, the type and the logical name, and no value", () => {
    expect(planStepLine(BASE[1]!)).toBe(
      "update cloudflare:index/workersScript:WorkersScript api",
    );
  });
});
