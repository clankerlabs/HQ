import {
  CROSS_OUTPUTS_ENV,
  makeContext,
  outputEdges,
  outputKey,
  orchestrator,
} from "../src/index.js";

const edge = { app: "api", stage: "production", key: "publicUrl" };

const def = (over: Record<string, unknown> = {}) =>
  orchestrator.app({
    name: "web",
    stages: { staging: {}, production: {} },
    dependsOn: [edge],
    run: () => ({}),
    ...over,
  } as never);

describe("dependsOn: the outputs another app published", () => {
  it("names the variable and the key the engine hands values under", () => {
    expect(CROSS_OUTPUTS_ENV).toBe("ORCHESTRATOR_CROSS_OUTPUTS");
    expect(outputKey(edge)).toBe("api/production#publicUrl");
  });

  it("lists the edges de-duplicated and in a stable order", () => {
    const d = def({
      dependsOn: [
        { app: "docs", stage: "staging", key: "siteId" },
        edge,
        { ...edge },
      ],
    });
    expect(outputEdges(d)).toEqual([
      edge,
      { app: "docs", stage: "staging", key: "siteId" },
    ]);
    expect(outputEdges(def({ dependsOn: undefined }))).toEqual([]);
  });

  it.each([
    [{ app: "Api", stage: "production", key: "k" }, /dependsOn app/],
    [{ app: "api", stage: "Prod", key: "k" }, /dependsOn stage/],
    [{ app: "api", stage: "production", key: "" }, /dependsOn key/],
    [{ app: "api", stage: "production", key: "a-b" }, /dependsOn key/],
    [{ app: "web", stage: "production", key: "k" }, /its own output/],
  ])("refuses the edge %p", (bad, message) => {
    expect(() => def({ dependsOn: [bad] })).toThrow(message);
  });

  it("hands run() the resolved value of a declared edge", () => {
    const ctx = makeContext(
      def(),
      "staging",
      {},
      {
        [outputKey(edge)]: "https://api.example.test",
      },
    );
    expect(ctx.output("api", "production", "publicUrl")).toBe(
      "https://api.example.test",
    );
  });

  it("refuses an edge that was not declared, naming how to declare it", () => {
    const ctx = makeContext(def(), "staging", {}, {});
    expect(() => ctx.output("docs", "staging", "siteId")).toThrow(
      /web\/staging reads output `siteId` of docs\/staging, but the edge is not declared: add \{ app: "docs"/,
    );
  });

  it("fails a declared edge the engine did not resolve, naming both apps and the key", () => {
    const ctx = makeContext(def(), "staging", {}, {});
    expect(() => ctx.output("api", "production", "publicUrl")).toThrow(
      /web\/staging reads output `publicUrl` of api\/production, which the engine did not resolve/,
    );
  });
});

describe("dependsOn accountId", () => {
  const ACCOUNT = "1234567890abcdef1234567890abcdef";
  it("accepts a state account id and keeps it on the edge", () => {
    const d = def({ dependsOn: [{ ...edge, accountId: ACCOUNT }] });
    expect(outputEdges(d)).toEqual([{ ...edge, accountId: ACCOUNT }]);
  });
  it("refuses a value that is not an account id", () => {
    expect(() => def({ dependsOn: [{ ...edge, accountId: "mine" }] })).toThrow(
      /dependsOn accountId `mine`/,
    );
  });
});
