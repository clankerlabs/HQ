import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { initHost } from "../src/init-host.js";
import {
  dockerInfo,
  DOCKER_RUNS,
  fakeProbes,
  ok,
  UBUNTU,
} from "./helpers/where-fakes.js";
import type { WhereReport } from "../src/where.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "where-verb-"));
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
    expect(result).toBe(0);
    expect(h.out.join("\n")).toContain("recommended: docker, profile docker");
    // It changed nothing in the folder it ran in, and wrote nothing to a host folder.
    expect(left).toEqual([]);
  });

  it("prints the report as JSON for an agent, whole", async () => {
    const h = harness();
    await inEmptyFolder(() => run(["where", "--json", "--skip-hosts"], h.io));
    const report = JSON.parse(h.out.join("\n")) as WhereReport;
    expect(Object.keys(report)).toEqual([
      "machine",
      "engines",
      "kubernetes",
      "egress",
      "hosts",
      "home",
      "sandbox",
      "browser",
      "recommendation",
    ]);
    expect(report.hosts).toEqual({ status: "skipped", reason: "--skip-hosts" });
    expect(report.recommendation.place).toBe("docker");
  });

  it("asks the hosts `egress hosts` lists for the docker profile's host: cdn.playwright.dev among them, no wildcard", async () => {
    const h = harness();
    await inEmptyFolder(() => run(["where", "--json"], h.io));
    const report = JSON.parse(h.out.join("\n")) as WhereReport;
    expect(report.hosts).toMatchObject({
      status: "probed",
      of: "local",
      from: "profile-default",
    });
    expect(h.where.reached).toContain("cdn.playwright.dev");
    expect(h.where.reached.some((n) => n.startsWith("*."))).toBe(false);
    expect(new Set(h.where.reached).size).toBe(h.where.reached.length);
  });

  it("asks no host in a cloud sandbox, says what lists them, and asks a named host file's", async () => {
    const env = { CLAUDE_CODE_REMOTE: "true" };
    const quiet = harness({ env });
    await inEmptyFolder(() => run(["where", "--json"], quiet.io));
    const report = JSON.parse(quiet.out.join("\n")) as WhereReport;
    expect(quiet.where.reached).toEqual([]);
    expect(report.hosts).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("hq sandbox setup --platform"),
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "where-verb-sandbox-"));
    try {
      const r = initHost({ dir, profile: "docker", id: "mine" });
      const asked = harness({ env });
      await run(["where", "--host", path.join(dir, r.written[0]!)], asked.io);
      expect(asked.where.reached.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks the hosts of the host file --host names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "where-verb-host-"));
    try {
      const r = initHost({ dir, profile: "docker", id: "mine" });
      expect(r.ok).toBe(true);
      const h = harness();
      expect(
        await run(
          ["where", "--host", path.join(dir, r.written[0]!), "--json"],
          h.io,
        ),
      ).toBe(0);
      expect((JSON.parse(h.out.join("\n")) as WhereReport).hosts).toMatchObject(
        { of: path.join(dir, "hosts", "mine.yml"), from: "host-file" },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a host that does not load, and a word it does not take", async () => {
    const h = harness();
    expect(await run(["where", "--host", "no-such-host-anywhere"], h.io)).toBe(
      1,
    );
    expect(h.err.join("\n")).toContain("error:");
    expect(h.where.calls).toEqual([]);
    const w = harness();
    expect(await run(["where", "here"], w.io)).toBe(2);
    expect(w.err.join("\n")).toContain("where takes no words");
  });

  it("is listed in help, with the one-line summary", async () => {
    const h = harness();
    expect(await run(["help"], h.io)).toBe(0);
    expect(h.out.join("\n")).toMatch(
      /where \[--host <id>\] \[--skip-hosts\] \[--json\]/,
    );
  });

  it("recommends the sandbox's own setup on a place with no engine, and Docker on one with", async () => {
    const none = harness({ script: {} });
    await run(["where", "--json", "--skip-hosts"], none.io);
    expect(
      (JSON.parse(none.out.join("\n")) as WhereReport).recommendation.place,
    ).toBe("in-place");
    const some = harness({
      script: {
        ...DOCKER_RUNS,
        "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "2" })),
      },
    });
    await run(["where", "--json", "--skip-hosts"], some.io);
    expect(
      (JSON.parse(some.out.join("\n")) as WhereReport).recommendation.place,
    ).toBe("docker");
  });
});
