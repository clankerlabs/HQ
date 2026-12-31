import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { initHost } from "../src/init/init-host.ts";
import {
  dockerInfo,
  DOCKER_RUNS,
  fakeProbes,
  ok,
  UBUNTU,
} from "./helpers/where-fakes.ts";
import type { WhereReport } from "../src/where/where.ts";

/**
 * `where`, as a verb: what it asks, what it prints, and that it leaves the folder it is run in as it was. The
 * live run is the acceptance (docs/portability.md names it); here the probes are fakes.
 */

function harness(world: Parameters<typeof fakeProbes>[0] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const where = fakeProbes({
    files: { "/etc/os-release": UBUNTU },
    script: DOCKER_RUNS,
    ...world,
  });
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: { ...where.env },
    where,
  };
  return { io, out, err, where };
}

/** Run in a fresh folder, and list what it holds after. */
async function inEmptyFolder<T>(
  f: (dir: string) => Promise<T>,
): Promise<{ result: T; left: string[] }> {
  const dir = tempDir("where-verb-");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const result = await f(dir);
    return { result, left: fs.readdirSync(dir) };
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("the where verb", () => {
  it("prints the report as text, and exits 0", async () => {
    const h = harness();
    const { result, left } = await inEmptyFolder(() => run(["where"], h.io));
    assert.equal(result, 0);
    assert.ok(h.out.join("\n").includes("recommended: docker, profile docker"));
    // It changed nothing in the folder it ran in, and wrote nothing to a host folder.
    assert.deepEqual(left, []);
  });

  it("prints the report as JSON for an agent, whole", async () => {
    const h = harness();
    await inEmptyFolder(() => run(["where", "--json", "--skip-hosts"], h.io));
    const report = JSON.parse(h.out.join("\n")) as WhereReport;
    assert.deepEqual(Object.keys(report), [
      "machine",
      "engines",
      "egress",
      "hosts",
      "home",
      "sandbox",
      "browser",
      "recommendation",
    ]);
    assert.deepEqual(report.hosts, {
      status: "skipped",
      reason: "--skip-hosts",
    });
    assert.equal(report.recommendation.place, "docker");
  });

  it("asks the hosts `egress hosts` lists for the docker profile's host: cdn.playwright.dev among them, no wildcard", async () => {
    const h = harness();
    await inEmptyFolder(() => run(["where", "--json"], h.io));
    const report = JSON.parse(h.out.join("\n")) as WhereReport;
    assertParts(report.hosts, {
      status: "probed",
      of: "local",
      from: "profile-default",
    });
    assert.ok(h.where.reached.includes("cdn.playwright.dev"));
    assert.equal(
      h.where.reached.some((n) => n.startsWith("*.")),
      false,
    );
    assert.equal(new Set(h.where.reached).size, h.where.reached.length);
  });

  it("asks no host in a cloud sandbox, says what lists them, and asks a named host file's", async () => {
    const env = { CLAUDE_CODE_REMOTE: "true" };
    const quiet = harness({ env });
    await inEmptyFolder(() => run(["where", "--json"], quiet.io));
    const report = JSON.parse(quiet.out.join("\n")) as WhereReport;
    assert.deepEqual(quiet.where.reached, []);
    assert.ok(report.hosts.status === "skipped");
    assert.ok(
      report.hosts.reason.includes("hq sandbox setup --platform"),
      report.hosts.reason,
    );
    const dir = tempDir("where-verb-sandbox-");
    try {
      const r = initHost({ dir, profile: "docker", id: "mine" });
      const asked = harness({ env });
      await run(["where", "--host", path.join(dir, r.written[0]!)], asked.io);
      assert.ok(asked.where.reached.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks the hosts of the host file --host names", async () => {
    const dir = tempDir("where-verb-host-");
    try {
      const r = initHost({ dir, profile: "docker", id: "mine" });
      assert.equal(r.ok, true);
      const h = harness();
      assert.equal(
        await run(
          ["where", "--host", path.join(dir, r.written[0]!), "--json"],
          h.io,
        ),
        0,
      );
      assertParts((JSON.parse(h.out.join("\n")) as WhereReport).hosts, {
        of: path.join(dir, "hosts", "mine.yml"),
        from: "host-file",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a host that does not load, and a word it does not take", async () => {
    const h = harness();
    assert.equal(
      await run(["where", "--host", "no-such-host-anywhere"], h.io),
      1,
    );
    assert.ok(h.err.join("\n").includes("error:"));
    assert.deepEqual(h.where.calls, []);
    const w = harness();
    assert.equal(await run(["where", "here"], w.io), 2);
    assert.ok(w.err.join("\n").includes("where takes no words"));
  });

  it("is listed in help, with the one-line summary", async () => {
    const h = harness();
    assert.equal(await run(["help"], h.io), 0);
    assert.match(
      h.out.join("\n"),
      /where \[--host <id>\] \[--skip-hosts\] \[--json\]/,
    );
  });

  it("recommends the sandbox's own setup on a place with no engine, and Docker on one with", async () => {
    const none = harness({ script: {} });
    await run(["where", "--json", "--skip-hosts"], none.io);
    assert.equal(
      (JSON.parse(none.out.join("\n")) as WhereReport).recommendation.place,
      "in-place",
    );
    const some = harness({
      script: {
        ...DOCKER_RUNS,
        "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "2" })),
      },
    });
    await run(["where", "--json", "--skip-hosts"], some.io);
    assert.equal(
      (JSON.parse(some.out.join("\n")) as WhereReport).recommendation.place,
      "docker",
    );
  });
});
