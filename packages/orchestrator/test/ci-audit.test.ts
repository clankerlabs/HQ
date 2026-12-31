import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { percentile } from "../src/ci/audit.ts";

/**
 * `orchestrator ci audit` (docs/ci-speed.md), driven through the CLI over a
 * fixture run: the jobs of an example CI run with their step timestamps
 * (invented names and dates, the step timings of a three-job run). The numbers below
 * were worked out by hand from those timestamps
 * (validate: set up 1 + checkout 4 + setup-node 4 + cache 7 + install 73 +
 * worker install 9 = 98 s of setup; post steps 9 s; 604 s in all), so a change
 * to how a job is split into waiting / setup / running is a visible edit to this
 * file and not a silent shift in a dashboard.
 */

const FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures",
  "ci-audit",
  "example-run.json",
);

type Pair = { p50: number; p95: number };
type Result = {
  runs: { n: number; wall: Pair; queue: Pair };
  jobs: {
    name: string;
    n: number;
    waiting: Pair;
    setup: Pair;
    running: Pair;
    teardown: Pair;
    total: Pair;
    biggest: string;
  }[];
  steps: { job: string; name: string; n: number; p50: number }[];
  biggest: string;
};

async function audit(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  fetchImpl?: typeof fetch,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await run(["ci", "audit", ...argv], {
    out: (s) => (out += s + "\n"),
    err: (s) => (err += s + "\n"),
    env,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { code, out, err };
}

describe("ci audit", () => {
  let result: Result;
  const job = (name: string) => result.jobs.find((j) => j.name === name)!;
  before(async () => {
    const r = await audit(["--fixture", FIXTURE, "--json"]);
    assert.equal(r.code, 0);
    result = JSON.parse(r.out) as Result;
  });

  it("splits the validate job into waiting, setup, running and teardown", () => {
    const v = job("validate");
    assert.equal(v.waiting.p50, 1);
    assert.equal(v.setup.p50, 98);
    assert.equal(v.teardown.p50, 9);
    assert.equal(v.running.p50, 497);
    assert.equal(v.total.p50, 604);
    assert.equal(
      v.waiting.p50 + v.setup.p50 + v.running.p50 + v.teardown.p50,
      v.total.p50 + v.waiting.p50,
    );
    assert.equal(v.biggest, "running");
  });

  it("counts container start-up as setup and leaves skipped steps out", () => {
    const a = job("api-e2e");
    assert.equal(a.setup.p50, 91);
    assert.equal(a.teardown.p50, 15);
    assert.equal(a.running.p50, 78);
    assert.equal(a.biggest, "setup");
    assert.equal(
      result.steps.some(
        (s) => s.name === "Upload Playwright report on failure",
      ),
      false,
    );
  });

  it("ignores a job that never ran", () => {
    assert.deepEqual(result.jobs.map((j) => j.name).sort(), [
      "api-e2e",
      "validate",
    ]);
  });

  it("names the slowest step of the slowest job first", () => {
    assertParts(result.steps[0], {
      job: "validate",
      name: "Unit tests",
      p50: 261,
    });
    assert.equal(result.biggest, "running");
  });

  it("prints a table an operator can paste", async () => {
    const { code, out } = await audit(["--fixture", FIXTURE]);
    assert.equal(code, 0);
    assert.ok(
      out.includes(
        "| validate | 1 | 1s / 1s | 1m38s / 1m38s | 8m17s / 8m17s |",
      ),
      out,
    );
    assert.ok(
      out.includes("| validate | Unit tests | 1 | 4m21s / 4m21s |"),
      out,
    );
  });

  it("refuses an unknown flag and a bad run count", async () => {
    const flag = await audit(["--nope"]);
    assert.equal(flag.code, 2);
    assert.ok(flag.err.includes("ci audit takes no --nope"), flag.err);
    const runs = await audit(["--runs", "zero"]);
    assert.equal(runs.code, 2);
  });

  it("needs a token and a repository unless it reads a fixture", async () => {
    const r = await audit([], {});
    assert.equal(r.code, 2);
    assert.ok(r.err.includes("GITHUB_TOKEN"), r.err);
  });

  it("reads the runs and their jobs from the REST API with the token", async () => {
    const run = {
      id: 7,
      conclusion: "success",
      created_at: "2026-11-01T10:00:00Z",
      run_started_at: "2026-11-01T10:00:01Z",
      updated_at: "2026-11-01T10:01:01Z",
    };
    const job = {
      name: "validate",
      conclusion: "success",
      created_at: "2026-11-01T10:00:01Z",
      started_at: "2026-11-01T10:00:02Z",
      completed_at: "2026-11-01T10:01:00Z",
      steps: [
        {
          name: "Install dependencies",
          conclusion: "success",
          started_at: "2026-11-01T10:00:02Z",
          completed_at: "2026-11-01T10:00:12Z",
        },
      ],
    };
    const urls: string[] = [];
    const auth: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      auth.push(
        String(
          (init?.headers as Record<string, string> | undefined)?.authorization,
        ),
      );
      const body = url.includes("/jobs")
        ? { jobs: [job] }
        : { workflow_runs: url.includes("&page=1") ? [run] : [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await audit(
      ["--workflow", "ci.yml", "--runs", "5", "--branch", "main", "--json"],
      { GITHUB_TOKEN: "t0ken", GITHUB_REPOSITORY: "acme/app" },
      fake,
    );
    assert.equal(r.code, 0);
    assert.ok(
      urls[0]?.includes(
        "/repos/acme/app/actions/workflows/ci.yml/runs?status=completed&per_page=100&page=1&branch=main",
      ),
    );
    assert.equal(
      urls.some((u) => u.includes("/actions/runs/7/jobs")),
      true,
    );
    assert.equal(
      auth.every((a) => a === "Bearer t0ken"),
      true,
    );
    const parsed = JSON.parse(r.out) as Result;
    assertParts(parsed.jobs[0], { name: "validate", n: 1 });
    assert.equal(parsed.jobs[0]!.setup.p50, 10);
  });

  it("names the status when the API refuses", async () => {
    const fake = (async () =>
      new Response("nope", { status: 403 })) as unknown as typeof fetch;
    const r = await audit(
      ["--workflow", "ci.yml"],
      { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "a/b" },
      fake,
    );
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("answered 403"), r.err);
  });
});

describe("ci audit percentile", () => {
  it("is nearest-rank", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.deepEqual(
      [
        percentile([], 50),
        percentile([5], 95),
        percentile(hundred, 50),
        percentile(hundred, 95),
        percentile([30, 10, 20], 50),
      ],
      [null, 5, 50, 95, 20],
    );
  });
});
