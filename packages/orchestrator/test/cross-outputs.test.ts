import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CROSS_OUTPUTS_ENV,
  makeContext,
  outputEdges,
  outputKey,
  orchestrator,
} from "../src/index.ts";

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
    assert.equal(CROSS_OUTPUTS_ENV, "ORCHESTRATOR_CROSS_OUTPUTS");
    assert.equal(outputKey(edge), "api/production#publicUrl");
  });

  it("lists the edges de-duplicated and in a stable order", () => {
    const d = def({
      dependsOn: [
        { app: "docs", stage: "staging", key: "siteId" },
        edge,
        { ...edge },
      ],
    });
    assert.deepEqual(outputEdges(d), [
      edge,
      { app: "docs", stage: "staging", key: "siteId" },
    ]);
    assert.deepEqual(outputEdges(def({ dependsOn: undefined })), []);
  });

  for (const [bad, message] of [
    [{ app: "Api", stage: "production", key: "k" }, /dependsOn app/],
    [{ app: "api", stage: "Prod", key: "k" }, /dependsOn stage/],
    [{ app: "api", stage: "production", key: "" }, /dependsOn key/],
    [{ app: "api", stage: "production", key: "a-b" }, /dependsOn key/],
    [{ app: "web", stage: "production", key: "k" }, /its own output/],
  ] as [{ app: string; stage: string; key: string }, RegExp][])
    it(`refuses the edge ${JSON.stringify(bad)}`, () => {
      assert.throws(() => def({ dependsOn: [bad] }), { message: message });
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
    assert.equal(
      ctx.output("api", "production", "publicUrl"),
      "https://api.example.test",
    );
  });

  it("refuses an edge that was not declared, naming how to declare it", () => {
    const ctx = makeContext(def(), "staging", {}, {});
    assert.throws(() => ctx.output("docs", "staging", "siteId"), {
      message:
        /web\/staging reads output `siteId` of docs\/staging, but the edge is not declared: add \{ app: "docs"/,
    });
  });

  it("fails a declared edge the engine did not resolve, naming both apps and the key", () => {
    const ctx = makeContext(def(), "staging", {}, {});
    assert.throws(() => ctx.output("api", "production", "publicUrl"), {
      message:
        /web\/staging reads output `publicUrl` of api\/production, which the engine did not resolve/,
    });
  });
});

describe("dependsOn accountId", () => {
  const ACCOUNT = "1234567890abcdef1234567890abcdef";
  it("accepts a state account id and keeps it on the edge", () => {
    const d = def({ dependsOn: [{ ...edge, accountId: ACCOUNT }] });
    assert.deepEqual(outputEdges(d), [{ ...edge, accountId: ACCOUNT }]);
  });
  it("refuses a value that is not an account id", () => {
    assert.throws(() => def({ dependsOn: [{ ...edge, accountId: "mine" }] }), {
      message: /dependsOn accountId `mine`/,
    });
  });
});
