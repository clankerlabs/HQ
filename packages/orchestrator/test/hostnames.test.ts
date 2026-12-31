import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orchestrator } from "../src/index.ts";

describe("hostnames", () => {
  it("production owns the apex and plain subdomains", () => {
    const h = orchestrator.hostnames("example.com", "production");
    assert.equal(h(), "example.com");
    assert.equal(h("api"), "api.example.com");
  });

  it("every other stage is flat-dash, with a label of its own when mapped", () => {
    const h = orchestrator.hostnames("example.com", "staging", {
      labels: { staging: "next" },
    });
    assert.equal(h(), "next.example.com");
    assert.equal(h("api"), "api-next.example.com");
    assert.equal(
      orchestrator.hostnames("example.com", "pod-alice")("app"),
      "app-pod-alice.example.com",
    );
  });

  it("the production stage can be named otherwise", () => {
    const h = orchestrator.hostnames("example.com", "live", {
      production: "live",
    });
    assert.equal(h("api"), "api.example.com");
  });

  it("refuses a bad zone and a sub that is not one label", () => {
    assert.throws(() => orchestrator.hostnames("nope", "production"), {
      message: /not a DNS zone/,
    });
    assert.throws(
      () => orchestrator.hostnames("example.com", "production")("a.b"),
      { message: /one DNS label/ },
    );
  });
});
