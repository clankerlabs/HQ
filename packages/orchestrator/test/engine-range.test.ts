import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  ENGINE_VERSION,
  compareVersions,
  engineRangeProblem,
  engineVersion,
  isEngineRange,
  parseRange,
  parseVersion,
  satisfies,
} from "../src/engine-range.js";
import { readDevcontainer } from "../src/devcontainer/read.js";
import { HqCustomizationsSchema } from "../src/schema/customizations.js";

const v = (s: string) => parseVersion(s)!;

describe("the engine range a repository declares", () => {
  it("parses versions, with a missing minor or patch as 0 and a leading v", () => {
    expect(v("1")).toEqual({ major: 1, minor: 0, patch: 0, pre: [] });
    expect(v("v1.26.3-rc.1")).toEqual({
      major: 1,
      minor: 26,
      patch: 3,
      pre: ["rc", "1"],
    });
    expect(parseVersion("one")).toBeUndefined();
    expect(parseVersion("1.2.3.4")).toBeUndefined();
  });

  it("orders by semver precedence: a pre-release is below its release, numeric ids numerically", () => {
    expect(compareVersions(v("1.2.3"), v("1.10.0"))).toBe(-1);
    expect(compareVersions(v("1.0.0-rc.1"), v("1.0.0"))).toBe(-1);
    expect(compareVersions(v("1.0.0-rc.2"), v("1.0.0-rc.10"))).toBe(-1);
    expect(compareVersions(v("1.0.0"), v("1.0.0"))).toBe(0);
  });

  it("holds every comparator of the range, and refuses what it cannot read", () => {
    const ok = (r: string, version: string) => {
      const p = parseRange(r);
      if (!("comparators" in p)) throw new Error(p.error);
      return satisfies(v(version), p.comparators);
    };
    expect(ok(">=1.25.0 <2.0.0", "1.25.0")).toBe(true);
    expect(ok(">=1.25.0 <2.0.0", "1.99.9")).toBe(true);
    expect(ok(">=1.25.0 <2.0.0", "2.0.0")).toBe(false);
    expect(ok(">=1.25.0 <2.0.0", "1.24.9")).toBe(false);
    expect(ok(">1.0.0", "1.0.0")).toBe(false);
    expect(ok("=1.0.0", "1.0.0")).toBe(true);
    expect(ok("<=1.0.0", "1.0.0")).toBe(true);
    for (const bad of [
      "",
      "^1.2.0",
      "~1.2.0",
      ">=1.0.0 || <0.5.0",
      "latest",
      "1.x",
    ])
      expect(isEngineRange(bad)).toBe(false);
  });

  it("names the range, the file and the running engine when the engine is outside it, and says nothing inside or when none is declared", () => {
    expect(engineRangeProblem(undefined, "f: engine")).toBeUndefined();
    expect(
      engineRangeProblem(">=1.0.0 <9.0.0", "f: engine", {
        ORCHESTRATOR_ENGINE_VERSION: "2.0.0",
      }),
    ).toBeUndefined();
    const p = engineRangeProblem(
      ">=1.0.0 <2.0.0",
      "infra/orchestrator.config.ts: engine",
      {
        ORCHESTRATOR_ENGINE_VERSION: "2.0.0",
      },
    )!;
    expect(p).toContain(
      "infra/orchestrator.config.ts: engine requires engine >=1.0.0 <2.0.0",
    );
    expect(p).toContain("this engine is 2.0.0");
    expect(engineRangeProblem("^1.0", "x: engine")).toMatch(/not a comparator/);
  });

  it("takes the running version from ORCHESTRATOR_ENGINE_VERSION only when it is a version", () => {
    expect(engineVersion({})).toBe(ENGINE_VERSION);
    expect(engineVersion({ ORCHESTRATOR_ENGINE_VERSION: "3.1.0" })).toBe(
      "3.1.0",
    );
    expect(engineVersion({ ORCHESTRATOR_ENGINE_VERSION: "nope" })).toBe(
      ENGINE_VERSION,
    );
  });

  it("is never behind the newest release tag this checkout knows (the release commit sets it, docs/releasing.md)", () => {
    let tags: string[] = [];
    try {
      tags = execFileSync("git", ["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*"], {
        cwd: path.resolve(__dirname, "..", "..", ".."),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split("\n")
        .filter(Boolean);
    } catch {
      return; // not a git checkout
    }
    const releases = tags
      .map(parseVersion)
      .filter((x) => x && x.pre.length === 0) as ReturnType<typeof v>[];
    for (const r of releases)
      expect(compareVersions(v(ENGINE_VERSION), r)).toBeGreaterThanOrEqual(0);
  });

  it("is a schema key of the dev-container block, and a malformed range is refused there", () => {
    expect(
      HqCustomizationsSchema.safeParse({ engine: ">=1.25.0 <2.0.0" }).success,
    ).toBe(true);
    const bad = HqCustomizationsSchema.safeParse({ engine: "^1" });
    expect(bad.success).toBe(false);
  });

  it("makes the dev-container reader refuse an engine outside the declared range, naming the file and key", () => {
    const text = (engine: string) =>
      JSON.stringify({
        image: "ghcr.io/clankerlabs/factory-base:1",
        forwardPorts: [3000],
        portsAttributes: { "3000": { label: "web" } },
        customizations: { orchestrator: { engine, repo: { name: "app" } } },
      });
    const opts = {
      label: ".devcontainer/devcontainer.json",
      hostRef: "./hosts/h.yml",
    };
    const inside = readDevcontainer(text(">=1.0.0 <9.0.0"), {
      ...opts,
      env: { ORCHESTRATOR_ENGINE_VERSION: "2.0.0" },
    });
    expect(inside.ok).toBe(true);
    const outside = readDevcontainer(text(">=1.0.0 <2.0.0"), {
      ...opts,
      env: { ORCHESTRATOR_ENGINE_VERSION: "2.0.0" },
    });
    expect(outside.ok).toBe(false);
    if (!outside.ok)
      expect(outside.errors.join("\n")).toContain(
        ".devcontainer/devcontainer.json: customizations.orchestrator.engine requires engine >=1.0.0 <2.0.0",
      );
    const skipped = readDevcontainer(text(">=1.0.0 <2.0.0"), {
      ...opts,
      skipEngineRange: true,
      env: { ORCHESTRATOR_ENGINE_VERSION: "2.0.0" },
    });
    expect(skipped.ok).toBe(true);
  });

  it("keeps the published schema's description of the key (the file is byte-pinned elsewhere)", () => {
    const schema = fs.readFileSync(
      path.resolve(
        __dirname,
        "..",
        "..",
        "..",
        "schemas",
        "devcontainer-customizations.v1.json",
      ),
      "utf8",
    );
    expect(schema).toContain('"engine"');
  });
});
