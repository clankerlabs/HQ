import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeContext, orchestrator } from "../src/index.ts";

/**
 * `orchestrator.app({ secrets })`: the stored values an app reads, declared where the
 * engine can see them before anything runs. A name outside the block is an error at
 * the read; an app without a block is not checked.
 */
const base = {
  name: "shop",
  stages: { staging: {} },
  run: () => ({}),
};

describe("the secrets block", () => {
  it("accepts required, optional and generated declarations", () => {
    const def = orchestrator.app({
      ...base,
      secrets: {
        sessionKey: { generate: "random-hex-32" },
        zoneId: { description: "The zone's id" },
        sentry: { required: false },
      },
    });
    assert.deepEqual(Object.keys(def.secrets!), [
      "sessionKey",
      "zoneId",
      "sentry",
    ]);
  });

  for (const [secrets, why] of [
    [{ "bad name": {} }, /is not a secret name/],
    [{ a: { generate: "nope" } }, /is not one of random-hex-16/],
    [{ a: { colour: "red" } }, /unknown key `colour`/],
    [{ a: { generate: "uuid", required: false } }, /never optional/],
  ] as const)
    it(`refuses ${JSON.stringify(secrets)}`, () => {
      assert.throws(
        () => orchestrator.app({ ...base, secrets: secrets as never }),
        { message: why },
      );
    });

  it("a read of an undeclared name fails at the read, naming the block", () => {
    const def = orchestrator.app({ ...base, secrets: { zoneId: {} } });
    const ctx = makeContext(def, "staging", { zoneId: "z", other: "o" });
    assert.equal(ctx.secret("zoneId"), "z");
    assert.throws(() => ctx.secret("other"), { message: /does not declare/ });
    assert.throws(() => ctx.optionalSecret("other"), {
      message: /does not declare/,
    });
  });

  it("an app with no block reads any name, as before", () => {
    const def = orchestrator.app(base);
    const ctx = makeContext(def, "staging", { other: "o" });
    assert.equal(ctx.secret("other"), "o");
  });
});
