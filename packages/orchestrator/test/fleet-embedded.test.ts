import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverFleetFile } from "../src/fleet/fleet-file.js";

/**
 * Where a verb finds the fleet file when it is given none: the `.hq/` folder of the folder
 * itself (or the `.hq/` folder given), and the same in each folder up to the top of the git
 * work tree: a sub-folder, or a linked worktree (`.git` is a file there). There is one layout:
 * a fleet file anywhere else is not found.
 */

let tmp: string;
const FLEET = "repos: []\n";

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hq-embedded-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function put(rel: string, text = FLEET): string {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

describe("discoverFleetFile", () => {
  it("the `.hq/` folder of the current folder: the relative path", () => {
    const here = process.cwd();
    put(".hq/factory.yml");
    process.chdir(tmp);
    try {
      expect(discoverFleetFile(".")).toBe(path.join(".hq", "factory.yml"));
    } finally {
      process.chdir(here);
    }
  });

  it("an `.hq/` folder holds it, in a repository of any purpose", () => {
    put(".git/HEAD", "ref: refs/heads/main\n");
    put(".hq/factory.yml");
    expect(discoverFleetFile(tmp)).toBe(path.join(tmp, ".hq", "factory.yml"));
  });

  it("the `.hq/` folder itself is a place to start from", () => {
    put(".git/HEAD", "x");
    put(".hq/factory.yml");
    expect(discoverFleetFile(path.join(tmp, ".hq"))).toBe(
      path.join(tmp, ".hq", "factory.yml"),
    );
  });

  it("a fleet file outside `.hq/` is not one", () => {
    put(".git/HEAD", "x");
    put("factory.yml");
    expect(discoverFleetFile(tmp)).toBe(path.join(tmp, ".hq", "factory.yml"));
    expect(fs.existsSync(discoverFleetFile(tmp))).toBe(false);
  });

  it("a sub-folder finds the file at the top of its work tree", () => {
    put(".git/HEAD", "x");
    put(".hq/factory.yml");
    fs.mkdirSync(path.join(tmp, "src", "deep"), { recursive: true });
    expect(discoverFleetFile(path.join(tmp, "src", "deep"))).toBe(
      path.join(tmp, ".hq", "factory.yml"),
    );
  });

  it("a linked worktree (`.git` is a file) is a top of its own", () => {
    put("main/.hq/factory.yml");
    put("task/.git", "gitdir: ../main/.git/worktrees/task\n");
    fs.mkdirSync(path.join(tmp, "task", "src"), { recursive: true });
    // The worktree has no `.hq/` of its own here: the search stops at its top, never the main checkout.
    expect(discoverFleetFile(path.join(tmp, "task", "src"))).toBe(
      path.join(tmp, "task", "src", ".hq", "factory.yml"),
    );
    put("task/.hq/factory.yml");
    expect(discoverFleetFile(path.join(tmp, "task", "src"))).toBe(
      path.join(tmp, "task", ".hq", "factory.yml"),
    );
  });

  it("never looks above the top of the work tree, nor up at all outside one", () => {
    put(".hq/factory.yml");
    put("inner/.git/HEAD", "x");
    fs.mkdirSync(path.join(tmp, "inner", "sub"), { recursive: true });
    expect(discoverFleetFile(path.join(tmp, "inner", "sub"))).toBe(
      path.join(tmp, "inner", "sub", ".hq", "factory.yml"),
    );
    fs.mkdirSync(path.join(tmp, "plain", "sub"), { recursive: true });
    expect(discoverFleetFile(path.join(tmp, "plain", "sub"))).toBe(
      path.join(tmp, "plain", "sub", ".hq", "factory.yml"),
    );
  });
});
