import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The id git gives the tree of a folder: every path, mode and byte, ignored files included. The folder is
 * read with a repository of its own outside it, so nothing is written into it and no setting of the
 * person's or the machine's git (a line-ending rule, an ignore file) changes the answer.
 */
export function treeOf(dir: string): string {
  const work = mkdtempSync(path.join(tmpdir(), "hq-tree-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: work,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_DIR: path.join(work, "git"),
        GIT_WORK_TREE: path.resolve(dir),
      },
    }).trim();
  try {
    git("init", "-q");
    git("add", "--all", "--force", ".");
    return git("write-tree");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
