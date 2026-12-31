// One checkout, as its own git knows it. Nothing is fetched and nothing is changed: a distance is from the trunk as last fetched.
import { spawnSync } from "node:child_process";

/** Runs git in a folder. -> what it printed, or null when it failed. */
export function git(dir: string, ...args: string[]): string | null {
  const r = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
    },
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

export interface Checkout {
  /** Null when no branch is checked out. */
  branch: string | null;
  commit: string;
  /** The remote's trunk (`origin/main`), or null when nothing was fetched. The distance from it is null then. */
  trunk: string | null;
  ahead: number | null;
  behind: number | null;
  /** How many files hold an edit no commit has, or null when git could not say. */
  uncommitted: number | null;
}

function trunkOf(dir: string): string | null {
  const named = git(
    dir,
    "symbolic-ref",
    "-q",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  const known = [named, "origin/main", "origin/master"];
  return (
    known.find((b) => b && git(dir, "rev-parse", "--verify", "--quiet", b)) ??
    null
  );
}

/** The state of the checkout at `dir`, or null when it is none (or has no commit). */
export function readCheckout(dir: string): Checkout | null {
  const commit = git(dir, "rev-parse", "--verify", "--quiet", "HEAD");
  if (!commit) return null;
  const trunk = trunkOf(dir);
  const counts =
    trunk && git(dir, "rev-list", "--left-right", "--count", `HEAD...${trunk}`);
  const [ahead = null, behind = null] = counts
    ? counts.split(/\s+/).map(Number)
    : [];
  const status = git(dir, "status", "--porcelain");
  return {
    branch: git(dir, "symbolic-ref", "--short", "-q", "HEAD"),
    commit,
    trunk,
    ahead,
    behind,
    uncommitted:
      status === null ? null : status.split("\n").filter(Boolean).length,
  };
}
