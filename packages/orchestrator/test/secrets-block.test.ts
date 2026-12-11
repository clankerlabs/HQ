import { makeContext, orchestrator } from "../src/index";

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
    expect(Object.keys(def.secrets!)).toEqual([
      "sessionKey",
      "zoneId",
      "sentry",
    ]);
  });

  it.each([
    [{ "bad name": {} }, /is not a secret name/],
    [{ a: { generate: "nope" } }, /is not one of random-hex-16/],
    [{ a: { colour: "red" } }, /unknown key `colour`/],
    [{ a: { generate: "uuid", required: false } }, /never optional/],
  ])("refuses %j", (secrets, why) => {
    expect(() =>
      orchestrator.app({ ...base, secrets: secrets as never }),
    ).toThrow(why);
  });

  it("a read of an undeclared name fails at the read, naming the block", () => {
    const def = orchestrator.app({ ...base, secrets: { zoneId: {} } });
    const ctx = makeContext(def, "staging", { zoneId: "z", other: "o" });
    expect(ctx.secret("zoneId")).toBe("z");
    expect(() => ctx.secret("other")).toThrow(/does not declare/);
    expect(() => ctx.optionalSecret("other")).toThrow(/does not declare/);
  });

  it("an app with no block reads any name, as before", () => {
    const def = orchestrator.app(base);
    const ctx = makeContext(def, "staging", { other: "o" });
    expect(ctx.secret("other")).toBe("o");
  });
});
