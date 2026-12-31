// A checkout's state and what changed between two of its commits. READ ONLY: no clone, no fetch, no merge.
import { existsSync } from "node:fs";
import path from "node:path";
import {
  currentHead,
  firstLine,
  hasCommit,
  isAncestor,
  remoteHead,
  tryGit,
  tryGitRaw,
} from "./git.ts";
import type { Repository } from "../client/wire.ts";

export interface CheckoutState {
  head: string | null;
  branch: string | null;
  dirty: boolean;
  status:
    | "unknown"
    | "missing"
    | "off-branch"
    | "synced"
    | "ahead"
    | "behind"
    | "diverged"
    | "blocked"
    | "error";
  detail: string | null;
}

export interface RepoStatus extends CheckoutState {
  /** Commits not pushed; 0 when unknown. */
  ahead: number;
  /** Commits the checkout lacks; 0 when unknown. */
  behind: number;
}

/**
 * What an agent that works in live trees may report without touching them (the chat agent). Compared with
 * the remote-tracking ref as last fetched and with the head the workspace knows (`repo.head`).
 * `ownBranch`: the branch an agent's own worktree is on (`agent/<label>`).
 */
export async function readRepoStatus(
  dir: string,
  repo: Partial<Repository> = {},
  { ownBranch }: { ownBranch?: string } = {},
): Promise<RepoStatus> {
  const out: RepoStatus = {
    head: null,
    branch: null,
    dirty: false,
    status: "unknown",
    detail: null,
    ahead: 0,
    behind: 0,
  };
  try {
    if (!existsSync(path.join(dir, ".git")))
      return { ...out, status: "missing", detail: `no checkout at ${dir}` };
    Object.assign(out, await currentHead(dir));
    const porcelain = await tryGit(dir, "status", "--porcelain");
    // `git status` that fails is not a clean tree: an unreadable checkout is an error, never "synced".
    if (porcelain === null)
      return {
        ...out,
        status: "error",
        detail: "git could not read this checkout (git status failed)",
      };
    out.dirty = porcelain !== "";
    const want = repo.branch || out.branch;
    // A checkout on `ownBranch` is an agent's own worktree (agents.chat.worktrees): the branch is
    // its own by design, so it is not "off" the branch the workspace tracks. It is read against that
    // branch and says which one it is on. Any other checkout that is on another branch is off-branch.
    const elsewhere = !!repo.branch && out.branch !== repo.branch;
    const own = elsewhere && !!ownBranch && out.branch === ownBranch;
    if (elsewhere && !own)
      return {
        ...out,
        status: "off-branch",
        detail: `on ${out.branch}; the workspace tracks ${repo.branch}`,
      };
    const remote = want ? await remoteHead(dir, want) : null;
    if (remote && out.head) {
      const counts = await tryGit(
        dir,
        "rev-list",
        "--left-right",
        "--count",
        `HEAD...${remote}`,
      );
      const [ahead, behind] = (counts ?? "").split(/\s+/).map(Number);
      out.ahead = ahead || 0;
      out.behind = behind || 0;
    }
    // A head the workspace knows and this checkout trails.
    if (
      repo.head &&
      out.head &&
      repo.head !== out.head &&
      (await hasCommit(dir, repo.head)) &&
      (await isAncestor(dir, out.head, repo.head))
    ) {
      const missing = await tryGit(
        dir,
        "rev-list",
        "--count",
        `HEAD..${repo.head}`,
      );
      out.behind = Math.max(out.behind, Number(missing) || 1);
    }
    const { ahead, behind } = out;
    if (ahead && behind) out.status = "diverged";
    else if (ahead) out.status = "ahead";
    else out.status = behind ? "behind" : "synced";
    const parts: string[] = [];
    if (own) parts.push(`on ${out.branch}`);
    if (ahead)
      parts.push(own ? `${ahead} not in ${want}` : `${ahead} unpushed`);
    if (behind) parts.push(`${behind} behind`);
    if (out.dirty)
      parts.push(`${porcelain.split("\n").length} changed file(s)`);
    if (!remote) parts.push("never fetched");
    out.detail = parts.join(", ") || null;
    return out;
  } catch (e) {
    return { ...out, status: "error", detail: firstLine(e) };
  }
}

export interface LineCounts {
  added: number;
  removed: number;
}

/**
 * Lines added and removed between two commits of a checkout (`git diff
 * --shortstat`, one line however large the range; a binary file counts 0). Null when git cannot say: a commit
 * the checkout does not have.
 */
export async function diffLines(
  dir: string,
  from: string,
  to: string,
): Promise<LineCounts | null> {
  const out = await tryGit(dir, "diff", "--shortstat", from, to);
  if (out === null) return null;
  // " 3 files changed, 12 insertions(+), 4 deletions(-)" -- either part may be absent.
  return {
    added: Number(/(\d+) insertions?\(\+\)/.exec(out)?.[1]) || 0,
    removed: Number(/(\d+) deletions?\(-\)/.exec(out)?.[1]) || 0,
  };
}

/**
 * The paths two commits of a checkout differ in (`git diff --name-only`, names verbatim). Null when git
 * cannot say: a commit the checkout does not have.
 */
export async function diffFiles(
  dir: string,
  from: string,
  to: string,
): Promise<string[] | null> {
  const out = await tryGitRaw(
    dir,
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    from,
    to,
  );
  return out === null ? null : out.split("\0").filter(Boolean);
}
