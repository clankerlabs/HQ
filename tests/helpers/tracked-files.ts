import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The files a guard scans: what git tracks when `root` is the top of a git work tree, else every file
 * under it except `.git` and `node_modules`. The published copy is first an exported folder with no
 * `.git`, and `git ls-files` run inside a folder of some OTHER repository answers with that
 * repository's view (often nothing), so the work tree's top must be `root` itself.
 */
export function trackedFiles(root: string): string[] {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (
    top.status === 0 &&
    fs.realpathSync(top.stdout.trim()) === fs.realpathSync(root)
  )
    return execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
    })
      .split("\0")
      .filter(Boolean);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(path.relative(root, abs).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out;
}
