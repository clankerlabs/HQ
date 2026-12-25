import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * `setup repo --pull-request --write`: the same files, as one pull request in the repository's own `origin`, opened
 * by the person who runs it with their own git and `gh` sign-in. It works in a worktree of the default branch, so
 * the person's checkout, branch and uncommitted work are not touched. It never opens one anywhere but `origin`.
 */

export interface PullRequestText {
  branch: string;
  title: string;
  body: string;
}

interface Opened {
  /** The pull request, or the page that opens it where `gh` could not. */
  url: string;
  opened: boolean;
  why?: string;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env });
  return {
    ok: r.status === 0,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? "").trim() || (r.error?.message ?? ""),
  };
}

export function openPullRequest<T extends { files: string[] }>(o: {
  dir: string;
  /** `owner/name` of `origin` on GitHub. */
  slug: string;
  env: NodeJS.ProcessEnv;
  /** Writes the change in the worktree and names the files it touched (none: there is nothing to open). */
  change: (worktree: string) => T;
  text: (result: T) => PullRequestText;
}): { result?: T; pr?: Opened; error?: string } {
  const git = (dir: string, ...args: string[]) =>
    run("git", ["-C", dir, ...args], {
      ...o.env,
      GIT_TERMINAL_PROMPT: "0",
    });
  const head = git(o.dir, "ls-remote", "--symref", "origin", "HEAD");
  const base = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head.out)?.[1];
  if (!base)
    return { error: `the default branch of origin was not read: ${head.err}` };
  const fetched = git(o.dir, "fetch", "--quiet", "origin", base);
  if (!fetched.ok) return { error: `git fetch failed: ${fetched.err}` };
  const start = git(o.dir, "rev-parse", "FETCH_HEAD").out;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-setup-"));
  const tree = path.join(tmp, path.basename(o.dir));
  try {
    const made = git(
      o.dir,
      "worktree",
      "add",
      "--quiet",
      "--detach",
      tree,
      start,
    );
    if (!made.ok) return { error: `git worktree add failed: ${made.err}` };
    const result = o.change(tree);
    if (result.files.length === 0) return { result };
    const { branch, title, body } = o.text(result);
    if (git(o.dir, "ls-remote", "--heads", "origin", branch).out !== "")
      return {
        result,
        error: `origin already has a branch ${branch}: merge or close its pull request and delete the branch, then run this again`,
      };
    const steps: [string, string[]][] = [
      ["git add", ["add", "--", ...result.files]],
      ["git commit", ["commit", "--quiet", "-m", title]],
      ["git push", ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]],
    ];
    for (const [name, args] of steps) {
      const r = git(tree, ...args);
      if (!r.ok) return { result, error: `${name} failed: ${r.err || r.out}` };
    }
    const asked = run(
      "gh",
      [
        "api",
        `repos/${o.slug}/pulls`,
        ...Object.entries({ title, head: branch, base, body }).flatMap(
          ([k, v]) => ["--raw-field", `${k}=${v}`],
        ),
        "--jq",
        ".html_url",
      ],
      o.env,
    );
    if (asked.ok && asked.out.startsWith("https://"))
      return { result, pr: { url: asked.out, opened: true } };
    return {
      result,
      pr: {
        url: `https://github.com/${o.slug}/compare/${base}...${branch}?expand=1`,
        opened: false,
        why: asked.err.split("\n")[0] || "gh gave no answer",
      },
    };
  } finally {
    git(o.dir, "worktree", "remove", "--force", tree);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
