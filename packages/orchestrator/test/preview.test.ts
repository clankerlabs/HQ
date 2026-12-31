import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import {
  classifyStage,
  isPreviewStage,
  makeContext,
  previewStageName,
  previewTtlMs,
  orchestrator,
  stageProtects,
} from "../src/index.ts";

const def = (over: Record<string, unknown> = {}) =>
  orchestrator.app({
    name: "demo",
    stages: { staging: {}, production: {} },
    preview: { pattern: "pr-{number}", ttl: "7d" },
    run: () => ({}),
    ...over,
  } as never);

describe("preview stages", () => {
  it("are the names the pattern produces, and only those", () => {
    const d = def();
    assert.equal(isPreviewStage(d, "pr-12"), true);
    assert.equal(isPreviewStage(d, "pr-"), false);
    assert.equal(isPreviewStage(d, "pr-12a"), false);
    assert.equal(isPreviewStage(d, "xpr-12"), false);
    assert.equal(isPreviewStage(d, "staging"), false);
    assert.equal(isPreviewStage(d, "production"), false);
    assert.equal(previewStageName(d, 7), "pr-7");
    assert.throws(() => previewStageName(d, 0), {
      message: /positive integer/,
    });
    assert.throws(() => previewStageName(def({ preview: undefined }), 7), {
      message: /no preview stages/,
    });
  });

  it("are never protected and carry the preview flag into run()", () => {
    const d = def();
    assert.equal(stageProtects(d, "pr-12"), false);
    assertParts(makeContext(d, "pr-12", {}), {
      stage: "pr-12",
      protect: false,
      preview: true,
    });
    assertParts(makeContext(d, "production", {}), {
      protect: true,
      preview: false,
    });
  });

  it("do not exist for an app that declares no pattern", () => {
    const d = def({ preview: undefined });
    assert.throws(() => stageProtects(d, "pr-12"), {
      message: /no stage `pr-12`/,
    });
    assert.throws(() => classifyStage(d, "pr-12"), { message: /no stage/ });
  });

  it("say what they are, with their lifetime", () => {
    const d = def();
    assert.deepEqual(classifyStage(d, "pr-3"), {
      app: "demo",
      stage: "pr-3",
      kind: "preview",
      protect: false,
      ttl: "7d",
    });
    assert.deepEqual(classifyStage(d, "production"), {
      app: "demo",
      stage: "production",
      kind: "stage",
      protect: true,
    });
    assertParts(
      classifyStage(def({ preview: { pattern: "pr-{number}" } }), "pr-3"),
      { ttl: "7d" },
    );
    assert.equal(previewTtlMs(d), 7 * 24 * 3600_000);
    assert.equal(
      previewTtlMs(def({ preview: { pattern: "pr-{number}", ttl: "12h" } })),
      12 * 3600_000,
    );
  });

  it("an undeclared stage that is not a preview is still refused, naming the pattern", () => {
    assert.throws(() => stageProtects(def(), "feature-x"), {
      message: /no stage `feature-x`.*previews: pr-\{number\}/,
    });
  });
});

describe("the preview declaration's rules", () => {
  for (const [why, pattern, message] of [
    ["no number", "pr", /preview-pattern.*exactly once/],
    ["two numbers", "pr-{number}-{number}", /preview-pattern.*exactly once/],
    ["a bare number", "{number}", /preview-pattern.*literal text/],
    ["an upper-case name", "PR-{number}", /preview-pattern.*stage name/],
    ["too long", `${"p".repeat(36)}-{number}`, /preview-pattern.*40/],
    ["a bad suffix", "pr-{number}_x", /preview-pattern/],
  ] as [string, string, RegExp][])
    it(`refuses a pattern with ${why}`, () => {
      assert.throws(() => def({ preview: { pattern } }), { message: message });
    });

  for (const ttl of ["", "7", "7w", "0d", "31d", "1.5d", "d"])
    it(`refuses the lifetime ${JSON.stringify(ttl)}`, () => {
      assert.throws(() => def({ preview: { pattern: "pr-{number}", ttl } }), {
        message: /preview-ttl/,
      });
    });

  it("names the rule when the pattern is named like production or a protected stage", () => {
    assert.throws(() => def({ preview: { pattern: "production-{number}" } }), {
      message: /\[preview-protected\].*production/,
    });
    assert.throws(() => def({ preview: { pattern: "production{number}" } }), {
      message: /\[preview-protected\]/,
    });
    assert.throws(
      () =>
        def({
          stages: { prod: { protect: true }, staging: {} },
          preview: { pattern: "prod-{number}" },
        }),
      { message: /\[preview-protected\].*prod/ },
    );
    // an unprotected stage with a similar prefix is fine
    assert.doesNotThrow(() =>
      def({
        stages: { staging: {}, production: {} },
        preview: { pattern: "stage-{number}" },
      }),
    );
  });

  it("refuses a listed stage the pattern would also match, naming the rule", () => {
    assert.throws(
      () =>
        def({
          stages: { production: {}, "pr-1": { protect: true } },
        }),
      { message: /\[preview-protected\].*`pr-1`/ },
    );
    assert.throws(() => def({ stages: { production: {}, "pr-2": {} } }), {
      message: /\[preview-collision\].*`pr-2`/,
    });
    // a listed stage that does not match is untouched
    assert.notEqual(
      def({ stages: { production: {}, "pr-main": {} } }),
      undefined,
    );
  });
});
