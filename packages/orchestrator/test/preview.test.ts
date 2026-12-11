import {
  classifyStage,
  isPreviewStage,
  makeContext,
  previewStageName,
  previewTtlMs,
  orchestrator,
  stageProtects,
} from "../src/index.js";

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
    expect(isPreviewStage(d, "pr-12")).toBe(true);
    expect(isPreviewStage(d, "pr-")).toBe(false);
    expect(isPreviewStage(d, "pr-12a")).toBe(false);
    expect(isPreviewStage(d, "xpr-12")).toBe(false);
    expect(isPreviewStage(d, "staging")).toBe(false);
    expect(isPreviewStage(d, "production")).toBe(false);
    expect(previewStageName(d, 7)).toBe("pr-7");
    expect(() => previewStageName(d, 0)).toThrow(/positive integer/);
    expect(() => previewStageName(def({ preview: undefined }), 7)).toThrow(
      /no preview stages/,
    );
  });

  it("are never protected and carry the preview flag into run()", () => {
    const d = def();
    expect(stageProtects(d, "pr-12")).toBe(false);
    expect(makeContext(d, "pr-12", {})).toMatchObject({
      stage: "pr-12",
      protect: false,
      preview: true,
    });
    expect(makeContext(d, "production", {})).toMatchObject({
      protect: true,
      preview: false,
    });
  });

  it("do not exist for an app that declares no pattern", () => {
    const d = def({ preview: undefined });
    expect(() => stageProtects(d, "pr-12")).toThrow(/no stage `pr-12`/);
    expect(() => classifyStage(d, "pr-12")).toThrow(/no stage/);
  });

  it("say what they are, with their lifetime", () => {
    const d = def();
    expect(classifyStage(d, "pr-3")).toEqual({
      app: "demo",
      stage: "pr-3",
      kind: "preview",
      protect: false,
      ttl: "7d",
    });
    expect(classifyStage(d, "production")).toEqual({
      app: "demo",
      stage: "production",
      kind: "stage",
      protect: true,
    });
    expect(
      classifyStage(def({ preview: { pattern: "pr-{number}" } }), "pr-3"),
    ).toMatchObject({ ttl: "7d" });
    expect(previewTtlMs(d)).toBe(7 * 24 * 3600_000);
    expect(
      previewTtlMs(def({ preview: { pattern: "pr-{number}", ttl: "12h" } })),
    ).toBe(12 * 3600_000);
  });

  it("an undeclared stage that is not a preview is still refused, naming the pattern", () => {
    expect(() => stageProtects(def(), "feature-x")).toThrow(
      /no stage `feature-x`.*previews: pr-\{number\}/,
    );
  });
});

describe("the preview declaration's rules", () => {
  it.each([
    ["no number", "pr", /preview-pattern.*exactly once/],
    ["two numbers", "pr-{number}-{number}", /preview-pattern.*exactly once/],
    ["a bare number", "{number}", /preview-pattern.*literal text/],
    ["an upper-case name", "PR-{number}", /preview-pattern.*stage name/],
    ["too long", `${"p".repeat(36)}-{number}`, /preview-pattern.*40/],
    ["a bad suffix", "pr-{number}_x", /preview-pattern/],
  ])("refuses a pattern with %s", (_why, pattern, message) => {
    expect(() => def({ preview: { pattern } })).toThrow(message);
  });

  it.each(["", "7", "7w", "0d", "31d", "1.5d", "d"])(
    "refuses the lifetime %p",
    (ttl) => {
      expect(() => def({ preview: { pattern: "pr-{number}", ttl } })).toThrow(
        /preview-ttl/,
      );
    },
  );

  it("names the rule when the pattern is named like production or a protected stage", () => {
    expect(() => def({ preview: { pattern: "production-{number}" } })).toThrow(
      /\[preview-protected\].*production/,
    );
    expect(() => def({ preview: { pattern: "production{number}" } })).toThrow(
      /\[preview-protected\]/,
    );
    expect(() =>
      def({
        stages: { prod: { protect: true }, staging: {} },
        preview: { pattern: "prod-{number}" },
      }),
    ).toThrow(/\[preview-protected\].*prod/);
    // an unprotected stage with a similar prefix is fine
    expect(() =>
      def({
        stages: { staging: {}, production: {} },
        preview: { pattern: "stage-{number}" },
      }),
    ).not.toThrow();
  });

  it("refuses a listed stage the pattern would also match, naming the rule", () => {
    expect(() =>
      def({
        stages: { production: {}, "pr-1": { protect: true } },
      }),
    ).toThrow(/\[preview-protected\].*`pr-1`/);
    expect(() => def({ stages: { production: {}, "pr-2": {} } })).toThrow(
      /\[preview-collision\].*`pr-2`/,
    );
    // a listed stage that does not match is untouched
    expect(def({ stages: { production: {}, "pr-main": {} } })).toBeDefined();
  });
});
