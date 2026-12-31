import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import { applyDrift, readDriftDir } from "../../src/container/fleet-drift.ts";
import { fleetStatus } from "../../src/container/fleet-status.ts";
import { FIXTURES } from "./helpers.ts";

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
  const dir = tempDir("fleet-drift-");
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
  const dir = tempDir("drift-results-");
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
    const got = files.map((f) => [f.slug, f.stage, f.state, f.checked ?? null]);
    assert.equal(got.length, 4);
    assert.equal(got[0]!.length, 4);
    assert.equal(got[0]![0]!, "acme/api");
    assert.equal(got[0]![1]!, "staging");
    assert.equal(got[0]![2]!, "unreadable");
    assert.equal(typeof got[0]![3]!, "string");
    assert.deepEqual(got[1]!, [
      "acme/web",
      "production",
      "drift",
      "2026-11-10T06:01:00.000Z",
    ]);
    assert.deepEqual(got[2]!, [
      "acme/web",
      "staging",
      "no drift",
      "2026-11-10T06:00:00.000Z",
    ]);
    assert.equal(got[3]!.length, 4);
    assert.equal(got[3]![0]!, "elsewhere/repo");
    assert.equal(got[3]![1]!, "staging");
    assert.equal(got[3]![2]!, "drift");
    assert.equal(typeof got[3]![3]!, "string");
  });

  it("a repository name with an underscore keeps it, and a stage is the last segment", () => {
    const dir = tempDir("drift-results-");
    fs.writeFileSync(
      path.join(dir, "acme__my_repo.v2__pr-12.md"),
      summary("a", "pr-12", false),
    );
    assertParts(readDriftDir(dir)[0], {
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
    assert.deepEqual(
      web.drift?.map((d) => [d.stage, d.state]),
      [
        ["production", "drift"],
        ["staging", "no drift"],
      ],
    );
    const got = r.entries.find((e) => e.slug === "acme/api")!.drift;
    assert.equal(got!.length, 1);
    assertParts(got![0]!, {
      stage: "staging",
      state: "unreadable",
    });
    assert.ok(
      r.warnings
        .join("\n")
        .includes(
          "drift results for elsewhere/repo, which the fleet does not list",
        ),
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
    assert.equal(code, 0);
    assert.ok(
      text.includes(
        "drift: production DRIFT (2026-11-10T06:01:00.000Z), staging clean (2026-11-10T06:00:00.000Z)",
      ),
      text,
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
    assert.equal(JSON.parse(j.join("")).entries[0].drift.length, 2);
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
    assert.equal(bad, 1);
    assert.ok(errs.join("").includes("--drift-dir"));
  });

  it("without --drift-dir nothing changes: no drift field", async () => {
    const s = await fleetStatus({ fleetPath: fleetFile(), offline: true });
    assert.equal(
      s.entries.every((e) => e.drift === undefined),
      true,
    );
  });
});
