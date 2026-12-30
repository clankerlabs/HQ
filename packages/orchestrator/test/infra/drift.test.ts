import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import {
  detectDrift,
  renderDrift,
  renderDriftSummary,
  stateChanges,
  stepsOf,
} from "../../src/infra/drift.js";
import { openRepoInfra } from "../../src/infra/repo.js";
import type { InfraIo } from "../../src/infra/driver.js";
import { exported, fakeInfra, previewed } from "../helpers/fake-infra.js";

/**
 * `orchestrator infra drift`: refresh the stage's state from the cloud, compare
 * (the checkpoint before/after, and the program against the refreshed state),
 * never apply. The program is faked and every call recorded.
 */
const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");
const BUCKET =
  "urn:pulumi:staging::fixture-app::cloudflare:index/r2Bucket:R2Bucket::assets";
const SITE =
  "urn:pulumi:staging::fixture-app::cloudflare:index/pagesProject:PagesProject::site";
const STACK =
  "urn:pulumi:staging::fixture-app::pulumi:pulumi:Stack::fixture-app-staging";
const SECRET = { "4dabf18193072939515e22adb298388d": "x", ciphertext: "abc" };

const state = (
  resources: { urn: string; type: string; outputs?: Record<string, unknown> }[],
) => ({ resources });

const res = (urn: string, outputs: Record<string, unknown> = {}) => ({
  urn,
  type: urn.split("::")[2]!,
  outputs,
});

function drifting(o: {
  before: ReturnType<typeof state>;
  after: ReturnType<typeof state>;
  diff: Parameters<typeof previewed>[0];
  calls?: string[];
}): InfraIo {
  let refreshed = false;
  return fakeInfra({
    answer: ({ args }) => {
      o.calls?.push(args.join(" "));
      if (args[0] === "refresh") refreshed = true;
      if (args[1] === "export")
        return exported((refreshed ? o.after : o.before).resources);
      return args[0] === "preview" ? previewed(o.diff) : undefined;
    },
  }).io;
}

const env = {
  REPLICATOR_STATE_TOKEN: "state-token-value",
  ORCHESTRATOR_STATE_ACCOUNT: "1234567890abcdef1234567890abcdef",
  ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
};

describe("stateChanges", () => {
  it("names a resource whose recorded outputs moved by PROPERTY, never by value, and one that is gone; a secret is never compared", () => {
    const before = state([
      res(STACK, { url: "a" }),
      res(BUCKET, { location: "weur", name: "assets", key: SECRET }),
      res(SITE, { branch: "main" }),
    ]);
    const after = state([
      res(STACK, { url: "b" }),
      res(BUCKET, { location: "enam", name: "assets", key: SECRET }),
    ]);
    expect(stateChanges(before, after)).toEqual([
      {
        type: "cloudflare:index/r2Bucket:R2Bucket",
        name: "assets",
        change: "changed",
        properties: ["location"],
      },
      {
        type: "cloudflare:index/pagesProject:PagesProject",
        name: "site",
        change: "gone",
        properties: [],
      },
    ]);
  });

  it("a re-encrypted secret (new ciphertext, same marker) is not a change", () => {
    const a = state([res(BUCKET, { key: SECRET })]);
    const b = state([res(BUCKET, { key: { ...SECRET, ciphertext: "zzz" } })]);
    expect(stateChanges(a, b)).toEqual([]);
  });
});

describe("stateChanges: expected churn", () => {
  it("a Pages project's deployment pointers move with every publish and are not drift; its other properties still are", () => {
    const a = {
      resources: [
        res(SITE, {
          branch: "main",
          latestDeployment: { id: "1" },
          canonicalDeployment: { id: "1" },
        }),
      ],
    };
    const moved = {
      resources: [
        res(SITE, {
          branch: "main",
          latestDeployment: { id: "2" },
          canonicalDeployment: { id: "2" },
        }),
      ],
    };
    expect(stateChanges(a, moved)).toEqual([]);
    const edited = {
      resources: [
        res(SITE, {
          branch: "other",
          latestDeployment: { id: "2" },
          canonicalDeployment: { id: "2" },
        }),
      ],
    };
    expect(stateChanges(a, edited)).toEqual([
      {
        type: "cloudflare:index/pagesProject:PagesProject",
        name: "site",
        change: "changed",
        properties: ["branch"],
      },
    ]);
  });
});

describe("detectDrift", () => {
  it("refreshes, then diffs, and never deploys or removes", async () => {
    const calls: string[] = [];
    const infra = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io: drifting({
        before: state([res(BUCKET, { location: "weur" })]),
        after: state([res(BUCKET, { location: "enam" })]),
        diff: [
          {
            op: "update",
            urn: BUCKET,
            type: "cloudflare:index/r2Bucket:R2Bucket",
            diffs: ["location"],
          },
        ],
        calls,
      }),
    });
    const r = await detectDrift(infra);
    expect(r.drifted).toBe(true);
    expect(r.changed).toHaveLength(1);
    expect(r.differs).toEqual([
      {
        op: "update",
        type: "cloudflare:index/r2Bucket:R2Bucket",
        name: "assets",
        properties: ["location"],
      },
    ]);
    expect(calls).toEqual([
      "stack export",
      "refresh --yes --skip-preview",
      "stack export",
      "preview --json",
    ]);
    expect(renderDrift(r).join("\n")).toContain(
      "DRIFT — 1 resource(s) changed outside, 1 step(s) differ",
    );
    expect(renderDriftSummary(r)).toContain(
      "| changed outside | `cloudflare:index/r2Bucket:R2Bucket` | `assets` | `location` |",
    );
  });

  it("a stage that matches its program is clean", async () => {
    const infra = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io: drifting({
        before: state([res(BUCKET, { a: 1 })]),
        after: state([res(BUCKET, { a: 1 })]),
        diff: [{ op: "same", urn: BUCKET, type: "x" }],
      }),
    });
    const r = await detectDrift(infra);
    expect(r.drifted).toBe(false);
    expect(renderDrift(r)).toEqual(["fixture-app/staging: no drift"]);
    expect(renderDriftSummary(r)).toContain("no drift");
  });

  it("stepsOf drops `same` steps", () => {
    expect(
      stepsOf([
        { op: "same", urn: BUCKET, type: "t" },
        { op: "create", urn: SITE, type: "t", diffs: null },
      ]),
    ).toEqual([{ op: "create", type: "t", name: "site", properties: [] }]);
  });
});

describe("orchestrator infra drift", () => {
  const cli = async (
    infra: InfraIo,
    extra: string[] = [],
    stage = "staging",
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      ["infra", "drift", "--config", CONFIG, "--stage", stage, ...extra],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env,
        infra,
      },
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("exits 2 on drift and writes the markdown summary for a scheduled run", async () => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "drift-")),
      "summary.md",
    );
    const r = await cli(
      drifting({
        before: state([res(BUCKET, { location: "weur" })]),
        after: state([res(BUCKET, { location: "enam" })]),
        diff: [],
      }),
      ["--summary-out", file],
    );
    expect(r.code).toBe(2);
    expect(r.out).toContain(
      "changed cloudflare:index/r2Bucket:R2Bucket assets (location)",
    );
    const md = fs.readFileSync(file, "utf8");
    expect(md).toContain("### fixture-app / staging: drift");
    expect(md).not.toContain("weur");
    expect(md).not.toContain("enam");
  });

  it("exits 0 when clean; a run that fails exits 1, never 2", async () => {
    const clean = await cli(
      drifting({ before: state([]), after: state([]), diff: [] }),
    );
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("fixture-app/staging: no drift");
    const failed = await cli(
      fakeInfra({
        answer: (c) =>
          c.args[0] === "refresh" ? { code: 1, stderr: "boom" } : undefined,
      }).io,
    );
    expect(failed.code).toBe(1);
  });
});
