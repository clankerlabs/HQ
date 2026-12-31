import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { orchestrator, makeContext, stageProtects } from "../src/index.ts";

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
    assert.equal(d.name, "demo");
  });

  for (const [name] of [
    ["Demo"],
    ["1demo"],
    ["de_mo"],
    [""],
    ["a".repeat(41)],
  ] as [string][])
    it(`refuses the name ${JSON.stringify(name)}`, () => {
      assert.throws(() => def({ name }), { message: /name/ });
    });

  it("refuses no stages, a bad stage name and a missing run", () => {
    assert.throws(() => def({ stages: {} }), { message: /at least one stage/ });
    assert.throws(() => def({ stages: { Prod: {} } }), {
      message: /stage `Prod`/,
    });
    assert.throws(() => def({ run: undefined }), {
      message: /run\(ctx\) or by terraform\(ctx\)/,
    });
  });
});

describe("stage protection and the run context", () => {
  it("protects `production` by default and honours an explicit setting", () => {
    const d = def();
    assert.equal(stageProtects(d, "production"), true);
    assert.equal(stageProtects(d, "staging"), false);
    assert.equal(stageProtects(d, "pod-alice"), false);
    const p = def({ stages: { staging: { protect: true } } });
    assert.equal(stageProtects(p, "staging"), true);
    assert.throws(() => stageProtects(d, "nope"), {
      message: /no stage `nope`/,
    });
  });

  it("hands run() the app, the stage, and secrets that fail loudly by name", () => {
    const ctx = makeContext(def(), "staging", { token: "t0k", empty: "" });
    assertParts(ctx, {
      app: "demo",
      stage: "staging",
      protect: false,
    });
    assert.equal(ctx.secret("token"), "t0k");
    assert.equal(ctx.optionalSecret("missing"), undefined);
    assert.equal(ctx.optionalSecret("empty"), undefined);
    assert.throws(() => ctx.secret("missing"), {
      message:
        /secret `missing` is not set for demo\/staging: hq infra secrets set missing/,
    });
    assert.throws(() => ctx.secret("empty"), { message: /is not set/ });
  });
});
