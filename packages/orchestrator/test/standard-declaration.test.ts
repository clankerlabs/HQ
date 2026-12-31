import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orchestrator } from "../src/index.ts";

const base = {
  name: "demo",
  stages: { production: {} },
  run() {},
};

describe("orchestrator.app standard", () => {
  it("accepts a declaration with reasoned exemptions", () => {
    assert.equal(
      orchestrator.app({
        ...base,
        standard: {
          profile: "repo",
          exempt: [{ path: "gateway", reason: "own lockfile" }],
        },
      }).standard?.profile,
      "repo",
    );
  });

  it("refuses an exemption without a reason", () => {
    assert.throws(
      () =>
        orchestrator.app({
          ...base,
          standard: {
            profile: "repo",
            exempt: [{ path: "gateway", reason: " " }],
          },
        }),
      { message: /needs a reason/ },
    );
  });

  it("refuses a declaration with no profile", () => {
    assert.throws(
      () => orchestrator.app({ ...base, standard: { profile: "" } }),
      { message: /standard\.profile/ },
    );
  });
});
