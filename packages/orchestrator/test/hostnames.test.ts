import { orchestrator } from "../src/index.js";

describe("hostnames", () => {
  it("production owns the apex and plain subdomains", () => {
    const h = orchestrator.hostnames("example.com", "production");
    expect(h()).toBe("example.com");
    expect(h("api")).toBe("api.example.com");
  });

  it("every other stage is flat-dash, with a label of its own when mapped", () => {
    const h = orchestrator.hostnames("example.com", "staging", {
      labels: { staging: "next" },
    });
    expect(h()).toBe("next.example.com");
    expect(h("api")).toBe("api-next.example.com");
    expect(orchestrator.hostnames("example.com", "pod-alice")("app")).toBe(
      "app-pod-alice.example.com",
    );
  });

  it("the production stage can be named otherwise", () => {
    const h = orchestrator.hostnames("example.com", "live", {
      production: "live",
    });
    expect(h("api")).toBe("api.example.com");
  });

  it("refuses a bad zone and a sub that is not one label", () => {
    expect(() => orchestrator.hostnames("nope", "production")).toThrow(
      /not a DNS zone/,
    );
    expect(() =>
      orchestrator.hostnames("example.com", "production")("a.b"),
    ).toThrow(/one DNS label/);
  });
});
