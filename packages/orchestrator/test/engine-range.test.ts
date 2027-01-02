import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
} from "../src/replica/engine-range.ts";
import { readDevcontainer } from "../src/devcontainer/read.ts";
import { HqCustomizationsSchema } from "../src/schema/customizations.ts";

const v = (s: string) => parseVersion(s)!;

describe("the engine range a repository declares", () => {
  it("parses versions, with a missing minor or patch as 0 and a leading v", () => {
    assert.deepEqual(v("1"), { major: 1, minor: 0, patch: 0, pre: [] });
    assert.deepEqual(v("v1.26.3-rc.1"), {
      major: 1,
      minor: 26,
      patch: 3,
      pre: ["rc", "1"],
    });
    assert.equal(parseVersion("one"), undefined);
    assert.equal(parseVersion("1.2.3.4"), undefined);
  });

  it("orders by semver precedence: a pre-release is below its release, numeric ids numerically", () => {
    assert.equal(compareVersions(v("1.2.3"), v("1.10.0")), -1);
    assert.equal(compareVersions(v("1.0.0-rc.1"), v("1.0.0")), -1);
    assert.equal(compareVersions(v("1.0.0-rc.2"), v("1.0.0-rc.10")), -1);
    assert.equal(compareVersions(v("1.0.0"), v("1.0.0")), 0);
  });

  it("holds every comparator of the range, and refuses what it cannot read", () => {
    const ok = (r: string, version: string) => {
      const p = parseRange(r);
      if (!("comparators" in p)) throw new Error(p.error);
      return satisfies(v(version), p.comparators);
    };
    assert.equal(ok(">=1.25.0 <2.0.0", "1.25.0"), true);
    assert.equal(ok(">=1.25.0 <2.0.0", "1.99.9"), true);
    assert.equal(ok(">=1.25.0 <2.0.0", "2.0.0"), false);
    assert.equal(ok(">=1.25.0 <2.0.0", "1.24.9"), false);
    assert.equal(ok(">1.0.0", "1.0.0"), false);
    assert.equal(ok("=1.0.0", "1.0.0"), true);
    assert.equal(ok("<=1.0.0", "1.0.0"), true);
    for (const bad of [
      "",
      "^1.2.0",
      "~1.2.0",
      ">=1.0.0 || <0.5.0",
      "latest",
      "1.x",
    ])
      assert.equal(isEngineRange(bad), false);
  });

  it("names the range, the file and the running engine when the engine is outside it, and says nothing inside or when none is declared", () => {
    assert.equal(engineRangeProblem(undefined, "f: engine"), undefined);
    assert.equal(
      engineRangeProblem(">=1.0.0 <9.0.0", "f: engine", {
        ORCHESTRATOR_ENGINE_VERSION: "2.0.0",
      }),
      undefined,
    );
    const p = engineRangeProblem(
      ">=1.0.0 <2.0.0",
      "infra/orchestrator.config.ts: engine",
      {
        ORCHESTRATOR_ENGINE_VERSION: "2.0.0",
      },
    )!;
    assert.ok(
      p.includes(
        "infra/orchestrator.config.ts: engine requires engine >=1.0.0 <2.0.0",
      ),
      p,
    );
    assert.ok(p.includes("this engine is 2.0.0"), p);
    assert.match(engineRangeProblem("^1.0", "x: engine")!, /not a comparator/);
  });

  it("takes the running version from ORCHESTRATOR_ENGINE_VERSION only when it is a version", () => {
    assert.equal(engineVersion({}), ENGINE_VERSION);
    assert.equal(
      engineVersion({ ORCHESTRATOR_ENGINE_VERSION: "3.1.0" }),
      "3.1.0",
    );
    assert.equal(
      engineVersion({ ORCHESTRATOR_ENGINE_VERSION: "nope" }),
      ENGINE_VERSION,
    );
  });

  it("is never behind the newest release tag this checkout knows (the release commit sets it, docs/releasing.md)", () => {
    let tags: string[] = [];
    try {
      tags = execFileSync("git", ["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*"], {
        cwd: path.resolve(import.meta.dirname, "..", "..", ".."),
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
      assert.ok(compareVersions(v(ENGINE_VERSION), r) >= 0);
  });

  it("is a schema key of the dev-container block, and a malformed range is refused there", () => {
    assert.equal(
      HqCustomizationsSchema.safeParse({ engine: ">=1.25.0 <2.0.0" }).success,
      true,
    );
    const bad = HqCustomizationsSchema.safeParse({ engine: "^1" });
    assert.equal(bad.success, false);
  });

  it("makes the dev-container reader refuse an engine outside the declared range, naming the file and key", () => {
    const text = (engine: string) =>
      JSON.stringify({
        image: "ghcr.io/clankerlabs/factory-base:6",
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
    assert.equal(inside.ok, true);
    const outside = readDevcontainer(text(">=1.0.0 <2.0.0"), {
      ...opts,
      env: { ORCHESTRATOR_ENGINE_VERSION: "2.0.0" },
    });
    assert.equal(outside.ok, false);
    if (!outside.ok)
      assert.ok(
        outside.errors
          .join("\n")
          .includes(
            ".devcontainer/devcontainer.json: customizations.orchestrator.engine requires engine >=1.0.0 <2.0.0",
          ),
      );
    const skipped = readDevcontainer(text(">=1.0.0 <2.0.0"), {
      ...opts,
      skipEngineRange: true,
      env: { ORCHESTRATOR_ENGINE_VERSION: "2.0.0" },
    });
    assert.equal(skipped.ok, true);
  });

  it("keeps the published schema's description of the key (the file is byte-pinned elsewhere)", () => {
    const schema = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "..",
        "..",
        "..",
        "schemas",
        "devcontainer-customizations.v1.json",
      ),
      "utf8",
    );
    assert.ok(schema.includes('"engine"'), schema);
  });
});
