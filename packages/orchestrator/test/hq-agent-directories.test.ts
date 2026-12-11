import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentDirectories, defaultLayout } from "../src/fleet/layout.js";
import { spawnSync } from "node:child_process";
import { AGENT_FILES_MODES } from "../src/schema/fleet.js";
import { agentFilesMode, checkHq, syncHq } from "../src/standard/hq.js";

/**
 * The folders an agent started in the HQ may read besides the HQ: they follow the
 * layout (`agentDirectories`, which `fleet list` reports as `readable`). The HQ is the
 * `.hq/` folder of a repository, so side by side is `../../`: the folder above the repository.
 * The engine writes no agent settings file: the HQ set is the rules file and the skills.
 */

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-dirs-"));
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
    expect(agentDirectories(hq, defaultLayout(hq))).toEqual(["../../"]);
  });

  it("a root inside the HQ needs no entry", () => {
    const hq = path.join(tmp, "hq", ".hq");
    const layout = { ...defaultLayout(hq), root: path.join(hq, "repos") };
    expect(agentDirectories(hq, layout)).toEqual([]);
  });

  it("a path that leaves the root is listed once, after the root", () => {
    const hq = path.join(tmp, "hq", ".hq");
    const layout = {
      ...defaultLayout(hq),
      root: path.join(hq, "repos"),
      paths: { app: "../../../elsewhere/app", web: "web" },
    };
    expect(agentDirectories(hq, layout)).toEqual(["../../elsewhere/app/"]);
  });
});

describe("what syncHq writes in an HQ", () => {
  it("the rules file and the engine's skills inside `.hq/`, and no agent settings file", () => {
    const dir = hqWith("");
    syncHq({ dir, write: true });
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(true);
    expect(
      fs.existsSync(path.join(dir, ".agents", "skills", "setup", "SKILL.md")),
    ).toBe(true);
    expect(fs.existsSync(path.join(dir, ".agents", "worker.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "hq", ".claude"))).toBe(false);
  });

  it("a repository with no rules file of its own gets one, once, that names the HQ's", () => {
    const dir = hqWith("");
    const r = syncHq({ dir, write: true });
    expect(r.created).toContain("AGENTS.md (at the repository's root)");
    const root = path.join(tmp, "hq", "AGENTS.md");
    expect(fs.readFileSync(root, "utf8")).toContain(".hq/AGENTS.md");
    fs.writeFileSync(root, "# mine\n");
    const again = syncHq({ dir, write: true });
    expect(again.created).not.toContain("AGENTS.md (at the repository's root)");
    expect(fs.readFileSync(root, "utf8")).toBe("# mine\n");
    expect(again.next.join("\n")).toContain(".hq/AGENTS.md");
  });

  it("without `write` nothing is written", () => {
    const dir = hqWith("");
    const r = syncHq({ dir, write: false });
    expect(r.created).toContain("AGENTS.md");
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "hq", "AGENTS.md"))).toBe(false);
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
    expect(agentFilesMode(hq)).toBe("pointer");
    fs.writeFileSync(path.join(top, "CLAUDE.md"), "# host rules\n");
    const r = syncHq({ dir: hq, write: true });
    expect(fs.existsSync(path.join(hq, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(hq, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(hq, ".claude"))).toBe(false);
    expect(fs.readFileSync(path.join(top, "CLAUDE.md"), "utf8")).toBe(
      "# host rules\n",
    );
    expect(r.next.join("\n")).toContain(".hq/AGENTS.md");
  });

  it("the check names the host's rules file that must point at .hq/AGENTS.md, CLAUDE.md first", () => {
    const { top, hq } = embedded();
    syncHq({ dir: hq, write: true });
    fs.writeFileSync(path.join(top, "AGENTS.md"), "# a\n");
    fs.writeFileSync(path.join(top, "CLAUDE.md"), "@AGENTS.md\n");
    const found = checkHq({ dir: hq });
    expect(found.map((f) => [f.path, f.message])).toEqual([
      ["CLAUDE.md", expect.stringContaining(".hq/AGENTS.md")],
    ]);
    fs.writeFileSync(
      path.join(top, "CLAUDE.md"),
      "@AGENTS.md\nSee .hq/AGENTS.md\n",
    );
    expect(checkHq({ dir: hq })).toEqual([]);
  });

  it("none writes and checks nothing", () => {
    const { hq } = embedded("agentFiles: none\n");
    expect(agentFilesMode(hq)).toBe("none");
    const r = syncHq({ dir: hq, write: true });
    expect([r.created, r.refreshed]).toEqual([[], []]);
    expect(fs.readdirSync(hq)).toEqual(["factory.yml"]);
    expect(checkHq({ dir: hq })).toEqual([]);
  });

  it("the modes are `pointer` and `none`: there is no third", () => {
    expect(AGENT_FILES_MODES).toEqual(["pointer", "none"]);
    expect(agentFilesMode(hqWith(""))).toBe("pointer");
  });
});
