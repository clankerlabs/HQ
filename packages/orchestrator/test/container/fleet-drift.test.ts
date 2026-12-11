import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import { applyDrift, readDriftDir } from "../../src/container/fleet-drift.js";
import { fleetStatus } from "../../src/container/fleet-status.js";
import { FIXTURES } from "./helpers.js";

/**
 * `orchestrator fleet status --drift-dir`: the last drift result per repository
 * and stage, read from a directory of summaries the scheduled drift run kept.
 * Read-only and optional; nothing here touches the network.
 */
const ACCESS = "    access:\n      github:\n        users: [alice]\n";
const FLEET = `version: 1
host: ./hosts/acme-hel1.yml
repos:
  - url: acme/web
    ref: main
${ACCESS}  - url: acme/api
    ref: main
${ACCESS}`;

function fleetFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-drift-"));
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(
    path.join(FIXTURES, "hosts", "acme-hel1.yml"),
    path.join(dir, "hosts", "acme-hel1.yml"),
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, FLEET);
  return file;
}

const summary = (app: string, stage: string, drifted: boolean, at?: string) =>
  `### ${app} / ${stage}: ${drifted ? "drift" : "no drift"}\n\n${drifted ? "| What | Kind |\n" : "The stage matches its program.\n"}${at ? `\n<!-- checked: ${at} -->\n` : ""}`;

function driftDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-results-"));
  const put = (name: string, text: string) =>
    fs.writeFileSync(path.join(dir, name), text);
  put(
    "acme__web__staging.md",
    summary("web", "staging", false, "2026-11-10T06:00:00Z"),
  );
  put(
    "acme__web__production.md",
    summary("web", "production", true, "2026-11-10T06:01:00Z"),
  );
  put("acme__API__staging.md", "no header in here\n");
  put("elsewhere__repo__staging.md", summary("x", "staging", true));
  put("README.md", "not a result\n");
  return dir;
}

describe("readDriftDir", () => {
  it("reads owner, repo and stage from the name, the state from the header and the time from its own line", () => {
    const files = readDriftDir(driftDir());
    expect(
      files.map((f) => [f.slug, f.stage, f.state, f.checked ?? null]),
    ).toEqual([
      ["acme/api", "staging", "unreadable", expect.any(String)],
      ["acme/web", "production", "drift", "2026-11-10T06:01:00.000Z"],
      ["acme/web", "staging", "no drift", "2026-11-10T06:00:00.000Z"],
      ["elsewhere/repo", "staging", "drift", expect.any(String)],
    ]);
  });

  it("a repository name with an underscore keeps it, and a stage is the last segment", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-results-"));
    fs.writeFileSync(
      path.join(dir, "acme__my_repo.v2__pr-12.md"),
      summary("a", "pr-12", false),
    );
    expect(readDriftDir(dir)[0]).toMatchObject({
      slug: "acme/my_repo.v2",
      stage: "pr-12",
      state: "no drift",
    });
  });
});

describe("fleet status with a drift directory", () => {
  it("hangs each repository's stages on its row, and warns about a result for a repository the fleet does not list", async () => {
    const status = await fleetStatus({ fleetPath: fleetFile(), offline: true });
    const r = applyDrift(status, readDriftDir(driftDir()));
    const web = r.entries.find((e) => e.slug === "acme/web")!;
    expect(web.drift?.map((d) => [d.stage, d.state])).toEqual([
      ["production", "drift"],
      ["staging", "no drift"],
    ]);
    expect(r.entries.find((e) => e.slug === "acme/api")!.drift).toEqual([
      expect.objectContaining({ stage: "staging", state: "unreadable" }),
    ]);
    expect(r.warnings.join("\n")).toContain(
      "drift results for elsewhere/repo, which the fleet does not list",
    );
  });

  it("the CLI prints the drift beside each entry, in JSON too, and refuses an unreadable directory", async () => {
    const file = fleetFile();
    const dir = driftDir();
    const out: string[] = [];
    const io = (sink: string[], err: string[] = []) => ({
      out: (s: string) => sink.push(s),
      err: (s: string) => err.push(s),
      env: {},
    });
    const code = await run(
      ["fleet", "status", "--fleet", file, "--offline", "--drift-dir", dir],
      io(out),
    );
    const text = out.join("\n");
    expect(code).toBe(0);
    expect(text).toContain(
      "drift: production DRIFT (2026-11-10T06:01:00.000Z), staging clean (2026-11-10T06:00:00.000Z)",
    );
    const j: string[] = [];
    await run(
      [
        "fleet",
        "status",
        "--fleet",
        file,
        "--offline",
        "--json",
        "--drift-dir",
        dir,
      ],
      io(j),
    );
    expect(JSON.parse(j.join("")).entries[0].drift).toHaveLength(2);
    const errs: string[] = [];
    const bad = await run(
      [
        "fleet",
        "status",
        "--fleet",
        file,
        "--offline",
        "--drift-dir",
        path.join(dir, "missing"),
      ],
      io([], errs),
    );
    expect(bad).toBe(1);
    expect(errs.join("")).toContain("--drift-dir");
  });

  it("without --drift-dir nothing changes: no drift field", async () => {
    const s = await fleetStatus({ fleetPath: fleetFile(), offline: true });
    expect(s.entries.every((e) => e.drift === undefined)).toBe(true);
  });
});
