import { orchestrator } from "../src/index.js";

const base = {
  name: "demo",
  stages: { production: {} },
  run() {},
};

describe("orchestrator.app standard", () => {
  it("accepts a declaration with reasoned exemptions", () => {
    expect(
      orchestrator.app({
        ...base,
        standard: {
          profile: "repo",
          exempt: [{ path: "gateway", reason: "own lockfile" }],
        },
      }).standard?.profile,
    ).toBe("repo");
  });

  it("refuses an exemption without a reason", () => {
    expect(() =>
      orchestrator.app({
        ...base,
        standard: {
          profile: "repo",
          exempt: [{ path: "gateway", reason: " " }],
        },
      }),
    ).toThrow(/needs a reason/);
  });

  it("refuses a declaration with no profile", () => {
    expect(() =>
      orchestrator.app({ ...base, standard: { profile: "" } }),
    ).toThrow(/standard\.profile/);
  });
});
