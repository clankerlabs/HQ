import { orchestrator, makeContext, stageProtects } from "../src/index.js";

const def = (over: Record<string, unknown> = {}) =>
  orchestrator.app({
    name: "demo",
    stages: { staging: {}, production: {}, "pod-alice": { protect: false } },
    run: () => ({}),
    ...over,
  } as never);

describe("orchestrator.app", () => {
  it("accepts a well-formed definition and returns it", () => {
    const d = def();
    expect(d.name).toBe("demo");
  });

  it.each([["Demo"], ["1demo"], ["de_mo"], [""], ["a".repeat(41)]])(
    "refuses the name %p",
    (name) => {
      expect(() => def({ name })).toThrow(/name/);
    },
  );

  it("refuses no stages, a bad stage name and a missing run", () => {
    expect(() => def({ stages: {} })).toThrow(/at least one stage/);
    expect(() => def({ stages: { Prod: {} } })).toThrow(/stage `Prod`/);
    expect(() => def({ run: undefined })).toThrow(
      /run\(ctx\) or by terraform\(ctx\)/,
    );
  });
});

describe("stage protection and the run context", () => {
  it("protects `production` by default and honours an explicit setting", () => {
    const d = def();
    expect(stageProtects(d, "production")).toBe(true);
    expect(stageProtects(d, "staging")).toBe(false);
    expect(stageProtects(d, "pod-alice")).toBe(false);
    const p = def({ stages: { staging: { protect: true } } });
    expect(stageProtects(p, "staging")).toBe(true);
    expect(() => stageProtects(d, "nope")).toThrow(/no stage `nope`/);
  });

  it("hands run() the app, the stage, and secrets that fail loudly by name", () => {
    const ctx = makeContext(def(), "staging", { token: "t0k", empty: "" });
    expect(ctx).toMatchObject({
      app: "demo",
      stage: "staging",
      protect: false,
    });
    expect(ctx.secret("token")).toBe("t0k");
    expect(ctx.optionalSecret("missing")).toBeUndefined();
    expect(ctx.optionalSecret("empty")).toBeUndefined();
    expect(() => ctx.secret("missing")).toThrow(
      /secret `missing` is not set for demo\/staging: hq infra secrets set missing/,
    );
    expect(() => ctx.secret("empty")).toThrow(/is not set/);
  });
});
