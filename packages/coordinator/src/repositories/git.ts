// The git command, for everything this client reads or changes in a checkout.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fieldOf, messageOf } from "../client/errors.ts";

const run = promisify(execFile);

/** What a git command printed, as it wrote it (porcelain columns start with a space). Throws git's own words. */
export async function gitRaw(dir: string, ...args: string[]): Promise<string> {
  try {
    // A path is printed as it is, whatever characters it holds.
    const quoting = ["-c", "core.quotePath=false"];
    const { stdout } = await run("git", [...quoting, ...args], {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (e) {
    const said = fieldOf(e, "stderr") || fieldOf(e, "stdout") || messageOf(e);
    throw new Error(String(said).trim());
  }
}

/** What a git command printed, trimmed. */
export const git = async (dir: string, ...args: string[]): Promise<string> =>
  (await gitRaw(dir, ...args)).trim();

/** The same, or null when git refused. */
export const tryGit = (dir: string, ...args: string[]) =>
  git(dir, ...args).catch(() => null);

export const tryGitRaw = (dir: string, ...args: string[]) =>
  gitRaw(dir, ...args).catch(() => null);

/** Is commit `a` an ancestor of `b`, or the same commit? */
export const isAncestor = async (
  dir: string,
  a: string,
  b: string,
): Promise<boolean> =>
  (await tryGit(dir, "merge-base", "--is-ancestor", a, b)) !== null;

/** Does the checkout hold this commit? */
export const hasCommit = async (dir: string, sha: string): Promise<boolean> =>
  (await tryGit(dir, "cat-file", "-e", `${sha}^{commit}`)) !== null;

/** The commit origin's branch is at, as last fetched. */
export const remoteHead = (dir: string, branch: string) =>
  tryGit(dir, "rev-parse", "--verify", `refs/remotes/origin/${branch}`);

/** The commit and the branch a checkout is on. */
export async function currentHead(dir: string) {
  return {
    head: await tryGit(dir, "rev-parse", "--verify", "HEAD"),
    branch: await tryGit(dir, "rev-parse", "--abbrev-ref", "HEAD"),
  };
}

/** A commit as a person reads it. */
export const shortSha = (sha: string | null | undefined): string =>
  sha ? sha.slice(0, 10) : "-";

/** The first line of what git said, for one line of a report. */
export const firstLine = (e: unknown): string =>
  messageOf(e).split("\n")[0]!.slice(0, 300);
