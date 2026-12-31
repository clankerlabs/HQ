import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir } from "@clankerlabs/common/testing";
import { agentDirectories, defaultLayout } from "../src/fleet/layout.ts";
import { AGENT_FILES_MODES } from "../src/schema/fleet.ts";
import { checkHq, syncHq } from "../src/standard/hq.ts";

/**
 * The folders an agent started in the HQ may read besides the HQ: they follow the
 * layout (`agentDirectories`, which `fleet list` reports as `readable`). The HQ is the
 * `.hq/` folder of a repository, so side by side is `../../`: the folder above the repository.
 * The engine writes no agent settings file: the HQ set is the rules file and the skills.
 */

let tmp: string;

beforeEach(() => {
  tmp = tempDir("hq-dirs-");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** The `.hq/` folder of a new git repository in the temp folder, holding a fleet file. */
function hqWith(workspace: string): string {
  const top = path.join(tmp, "hq");
  const dir = path.join(top, ".hq");
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", top]);
  fs.writeFileSync(
    path.join(dir, "factory.yml"),
    `repos:\n  - url: https://example.com/acme/app.git\n${workspace}`,
  );
  return dir;
}

describe("agentDirectories", () => {
  it("side by side is the folder above the repository that holds the HQ", () => {
    const hq = path.join(tmp, "hq", ".hq");
    assert.deepEqual(agentDirectories(hq, defaultLayout(hq)), ["../../"]);
  });

  it("a root inside the HQ needs no entry", () => {
    const hq = path.join(tmp, "hq", ".hq");
    const layout = { ...defaultLayout(hq), root: path.join(hq, "repos") };
    assert.deepEqual(agentDirectories(hq, layout), []);
  });

  it("a path that leaves the root is listed once, after the root", () => {
    const hq = path.join(tmp, "hq", ".hq");
    const layout = {
      ...defaultLayout(hq),
      root: path.join(hq, "repos"),
      paths: { app: "../../../elsewhere/app", web: "web" },
    };
    assert.deepEqual(agentDirectories(hq, layout), ["../../elsewhere/app/"]);
  });
});

describe("what syncHq writes in an HQ", () => {
  it("the rules file and the engine's skills inside `.hq/`, and no agent settings file", () => {
    const dir = hqWith("");
    syncHq({ dir, write: true });
    assert.equal(fs.existsSync(path.join(dir, "AGENTS.md")), true);
    assert.equal(
      fs.existsSync(path.join(dir, ".agents", "skills", "setup", "SKILL.md")),
      true,
    );
    assert.equal(fs.existsSync(path.join(dir, ".agents", "worker.md")), true);
    assert.equal(fs.existsSync(path.join(dir, ".claude")), false);
    assert.equal(fs.existsSync(path.join(dir, "CLAUDE.md")), false);
    assert.equal(fs.existsSync(path.join(tmp, "hq", ".claude")), false);
  });

  it("a repository with no rules file of its own gets one, once, that names the HQ's", () => {
    const dir = hqWith("");
    const r = syncHq({ dir, write: true });
    assert.ok(r.created.includes("AGENTS.md (at the repository's root)"));
    const root = path.join(tmp, "hq", "AGENTS.md");
    assert.ok(fs.readFileSync(root, "utf8").includes(".hq/AGENTS.md"));
    fs.writeFileSync(root, "# mine\n");
    const again = syncHq({ dir, write: true });
    assert.ok(!again.created.includes("AGENTS.md (at the repository's root)"));
    assert.equal(fs.readFileSync(root, "utf8"), "# mine\n");
    assert.ok(again.next.join("\n").includes(".hq/AGENTS.md"));
  });

  it("without `write` nothing is written", () => {
    const dir = hqWith("");
    const r = syncHq({ dir, write: false });
    assert.ok(r.created.includes("AGENTS.md"));
    assert.equal(fs.existsSync(path.join(dir, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(tmp, "hq", "AGENTS.md")), false);
  });
});

describe("agentFiles", () => {
  function embedded(extra = ""): { top: string; hq: string } {
    const top = path.join(tmp, "host");
    fs.mkdirSync(path.join(top, ".hq"), { recursive: true });
    spawnSync("git", ["init", "-q", top]);
    fs.writeFileSync(
      path.join(top, ".hq", "factory.yml"),
      `repos:\n  - url: https://example.com/acme/app.git\n${extra}`,
    );
    return { top, hq: path.join(top, ".hq") };
  }

  it("an HQ in .hq/ is pointer by default: its own AGENTS.md, nothing else of the host's", () => {
    const { top, hq } = embedded();
    fs.writeFileSync(path.join(top, "CLAUDE.md"), "# host rules\n");
    const r = syncHq({ dir: hq, write: true });
    assert.equal(fs.existsSync(path.join(hq, "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(hq, "CLAUDE.md")), false);
    assert.equal(fs.existsSync(path.join(hq, ".claude")), false);
    assert.equal(
      fs.readFileSync(path.join(top, "CLAUDE.md"), "utf8"),
      "# host rules\n",
    );
    assert.ok(r.next.join("\n").includes(".hq/AGENTS.md"));
  });

  it("the check names the host's rules file that must point at .hq/AGENTS.md, CLAUDE.md first", () => {
    const { top, hq } = embedded();
    syncHq({ dir: hq, write: true });
    fs.writeFileSync(path.join(top, "AGENTS.md"), "# a\n");
    fs.writeFileSync(path.join(top, "CLAUDE.md"), "@AGENTS.md\n");
    const found = checkHq({ dir: hq });
    const got = found.map((f) => [f.path, f.message]);
    assert.equal(got.length, 1);
    assert.equal(got[0]!.length, 2);
    assert.equal(got[0]![0]!, "CLAUDE.md");
    assert.ok(got[0]![1]!.includes(".hq/AGENTS.md"), got[0]![1]!);
    fs.writeFileSync(
      path.join(top, "CLAUDE.md"),
      "@AGENTS.md\nSee .hq/AGENTS.md\n",
    );
    assert.deepEqual(checkHq({ dir: hq }), []);
  });

  it("none writes and checks nothing", () => {
    const { hq } = embedded("agentFiles: none\n");
    const r = syncHq({ dir: hq, write: true });
    assert.deepEqual([r.created, r.refreshed], [[], []]);
    assert.deepEqual(fs.readdirSync(hq), ["factory.yml"]);
    assert.deepEqual(checkHq({ dir: hq }), []);
  });

  it("the modes are `pointer` and `none`: there is no third", () => {
    assert.deepEqual(AGENT_FILES_MODES, ["pointer", "none"]);
  });
});
