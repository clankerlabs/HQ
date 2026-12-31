// hq worktree: the one way a git worktree is made, listed and removed in the HQ's layout. A pod
// (images/bin/factory-start), a laptop and a cloud sandbox all use the same place and the same
// branch, so two agents never edit the same files and nothing is left behind:
//
//   <root>/.worktrees/<label>/<repo>     on the branch agent/<label>, made from the trunk
//
// `<root>` is the folder that holds the repositories side by side (a pod's /workspace, the HQ's parent
// folder). A worktree is the agent's own space: it lands like any checkout (rebase on the trunk, push
// HEAD:main), and it is removed only when it holds nothing that is not on the trunk. Nothing here
// forces: no `--force`, no `-D`, no reset.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
} from "node:fs";
import path from "node:path";

/** What a label may be: it is a folder name and a branch name, so no slash, no dot-dot, no leading dash. */
export const LABEL = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const FOLDER = ".worktrees";
const FETCH_TIMEOUT_MS = 60_000;

/** A refusal with a reason a person reads; the verb prints it and exits 1. */
export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeError";
  }
}

interface GitResult {
  code: number;
  out: string;
  err: string;
}

/** What `add` did for one repository. */
interface Added {
  repo: string;
  path: string;
  branch: string;
  created: boolean;
  base: string | null;
}

/** A linked worktree of a repository, and what removing it would lose. */
export interface Worktree {
  repo: string;
  path: string;
  branch: string;
  managed: boolean;
  label: string;
  dirty: boolean;
  /** Commits that are not on the trunk by patch; null when there is no trunk to compare with. */
  unlanded: number | null;
  prunable: boolean;
  locked: boolean;
  touched: number;
}

/** A listed worktree with the checkout it belongs to and that repository's trunk. */
interface Listed extends Worktree {
  checkout: string;
  trunk: string | null;
}

interface Removal {
  path: string;
  removed: boolean;
  /** Why it stays; empty when it does not. */
  reason: string;
  branch?: "" | "deleted" | "kept";
  /** A dry run found that it can go. */
  would?: boolean;
}

function git(
  cwd: string,
  args: string[],
  { timeout }: { timeout?: number } = {},
): GitResult {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    // GIT_OPTIONAL_LOCKS=0: reading a worktree must not refresh its index, or looking at it would count as touching it.
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
    },
  });
  return {
    code: r.status ?? 1,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? "").trim(),
  };
}

/** The checkout a folder belongs to, as the repository's own folder (never a linked worktree's). */
export function repoOf(dir: string): string {
  const common = git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (common.code !== 0)
    throw new WorktreeError(`${dir} is not in a git repository`);
  const gitDir = common.out;
  return path.basename(gitDir) === ".git" ? path.dirname(gitDir) : gitDir;
}

/** The folder that holds the repositories side by side, for a repository. */
export function rootOf(repo: string): string {
  return path.dirname(repo);
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * Where a command runs: inside a repository (`here`, and the folder that holds it is the root), or in the
 * folder that holds the repositories (`here` is null).
 */
function context(cwd: string): { here: string | null; root: string } {
  const r = git(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (r.code === 0) {
    const here = repoOf(cwd);
    return { here, root: rootOf(here) };
  }
  if (siblings(cwd).length) return { here: null, root: real(cwd) };
  throw new WorktreeError(`${cwd} is not in a git repository, and holds none`);
}

/** The repositories next to each other under `root`: each child folder that is a git checkout of its own. */
export function siblings(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  return names
    .map((n) => path.join(root, n))
    .filter((p) =>
      statSync(path.join(p, ".git"), { throwIfNoEntry: false })?.isDirectory(),
    );
}

/** The trunk of a repository as a ref: origin's default branch, else origin/main or origin/master; null when there is none. */
export function trunkOf(repo: string): string | null {
  const head = git(repo, [
    "symbolic-ref",
    "-q",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (head.code === 0 && head.out) return head.out;
  for (const ref of ["origin/main", "origin/master"]) {
    if (
      git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).code === 0
    )
      return ref;
  }
  return null;
}

/** A label from a name a harness chose (`bold-oak-a3f2`, `Fix Login`): lower case, safe characters only. */
export function labelFrom(name: string): string {
  const label = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 40)
    .replace(/[-._]+$/, "");
  if (!LABEL.test(label))
    throw new WorktreeError(
      `\`${name}\` is not a worktree label (lower case letters, digits, . _ -; at most 40)`,
    );
  return label;
}

function checkLabel(label: string): void {
  if (!LABEL.test(label)) {
    throw new WorktreeError(
      `\`${label}\` is not a worktree label: lower case letters, digits, . _ - (at most 40, no slash, not starting with a dot)`,
    );
  }
}

/**
 * Make (or find again) the worktree of `label` for each repository: `<root>/.worktrees/<label>/<repo>` on
 * `agent/<label>`, from `from` (default: the repository's trunk after a best-effort fetch, else its HEAD).
 * `repos` are folder names beside the repository `cwd` is in; `all` takes every checkout of the root.
 * -> [{repo, path, branch, created, base}]
 */
export function add({
  cwd,
  label,
  repos = [],
  all = false,
  from,
  detach = false,
  fetch = true,
}: {
  cwd: string;
  label: string;
  repos?: string[];
  all?: boolean;
  from?: string;
  detach?: boolean;
  fetch?: boolean;
}): Added[] {
  checkLabel(label);
  const { here, root } = context(cwd);
  const wanted = all
    ? siblings(root)
    : [...(here ? [here] : []), ...repos.map((n) => path.join(root, n))];
  if (!wanted.length)
    throw new WorktreeError(
      "name the repositories: --repo <name> (repeat it) or --all",
    );
  const done: Added[] = [];
  for (const repo of new Set(wanted)) {
    if (!existsSync(path.join(repo, ".git")))
      throw new WorktreeError(
        `${repo} is not a git checkout (hq fleet clone fetches the fleet's repositories)`,
      );
    const dest = path.join(root, FOLDER, label, path.basename(repo));
    const branch = `agent/${label}`;
    if (existsSync(path.join(dest, ".git"))) {
      done.push({
        repo: path.basename(repo),
        path: dest,
        branch: currentBranch(dest),
        created: false,
        base: null,
      });
      continue;
    }
    const trunk = trunkOf(repo);
    if (fetch && trunk)
      git(repo, ["fetch", "-q", "origin", trunk.replace(/^origin\//, "")], {
        timeout: FETCH_TIMEOUT_MS,
      });
    const base = from ?? trunk ?? "HEAD";
    git(repo, ["worktree", "prune"]);
    let r: GitResult;
    if (detach) r = git(repo, ["worktree", "add", "--detach", dest, base]);
    else if (
      git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
        .code === 0
    )
      r = git(repo, ["worktree", "add", dest, branch]);
    else r = git(repo, ["worktree", "add", "-b", branch, dest, base]);
    if (r.code !== 0)
      throw new WorktreeError(
        `could not make ${dest}: ${r.err.split("\n").pop() || "git refused"}`,
      );
    done.push({
      repo: path.basename(repo),
      path: dest,
      branch: detach ? "" : branch,
      created: true,
      base,
    });
  }
  return done;
}

function currentBranch(dir: string): string {
  const r = git(dir, ["symbolic-ref", "-q", "--short", "HEAD"]);
  return r.code === 0 ? r.out : "";
}

/** The linked worktrees of one repository, from `git worktree list --porcelain`. */
function linked(repo: string) {
  const r = git(repo, ["worktree", "list", "--porcelain"]);
  if (r.code !== 0) return [];
  const blocks = r.out
    .split(/\n\n+/)
    .map((b) =>
      Object.fromEntries(
        b
          .split("\n")
          .map((l) => [l.split(" ")[0], l.slice(l.indexOf(" ") + 1)]),
      ),
    );
  return blocks
    .slice(1)
    .filter((b) => b.worktree)
    .map((b) => ({
      path: b.worktree,
      head: b.HEAD ?? "",
      branch: (b.branch ?? "").replace(/^refs\/heads\//, ""),
      detached: "detached" in b,
      prunable: "prunable" in b,
      locked: "locked" in b,
    }));
}

/** When a worktree was last touched: the newest of its link file and its git folder's HEAD, index and log. */
function touched(dir: string): number {
  const gitDir = git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
  ]).out;
  const files = [
    path.join(dir, ".git"),
    ...["HEAD", "index", "logs/HEAD"].map((f) => path.join(gitDir, f)),
  ];
  return Math.max(
    0,
    ...files.map((f) => statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0),
  );
}

/** Every linked worktree of the repositories under the root of `cwd`, with what removing it would lose. */
export const list = ({ cwd }: { cwd: string }): Worktree[] =>
  listed(cwd).map(
    ({ checkout: _checkout, trunk: _trunk, ...worktree }) => worktree,
  );

function listed(cwd: string): Listed[] {
  const { here, root } = context(cwd);
  const managedRoot = path.join(real(root), FOLDER) + path.sep;
  const out: Listed[] = [];
  for (const repo of new Set([...(here ? [here] : []), ...siblings(root)])) {
    const trunk = trunkOf(repo);
    for (const w of linked(repo)) {
      const exists = existsSync(w.path);
      const managed = real(w.path).startsWith(managedRoot);
      let dirty = false;
      let unlanded: number | null = null;
      if (exists && !w.prunable) {
        dirty = git(w.path, ["status", "--porcelain"]).out !== "";
        if (trunk)
          unlanded = git(w.path, ["cherry", trunk, "HEAD"])
            .out.split("\n")
            .filter((l) => l.startsWith("+")).length;
      }
      out.push({
        repo: path.basename(repo),
        path: w.path,
        branch: w.branch,
        managed,
        label: managed
          ? real(w.path).slice(managedRoot.length).split(path.sep)[0]!
          : "",
        dirty,
        unlanded,
        prunable: w.prunable,
        locked: w.locked,
        touched: exists && !w.prunable ? touched(w.path) : 0,
        checkout: repo,
        trunk,
      });
    }
  }
  return out;
}

/** Why a worktree may not be removed, or null when it may. */
export function whyKept(w: Worktree): string | null {
  if (w.locked) return "it is locked";
  if (w.prunable) return null;
  if (w.dirty) return "it has uncommitted changes";
  if (w.unlanded === null) return "its repository has no trunk to compare with";
  if (w.unlanded > 0)
    return `${w.unlanded} commit(s) on it are not on the trunk`;
  return null;
}

/** Remove one listed worktree if it holds nothing that is not on the trunk. */
function removeOne(w: Listed): Removal {
  const reason = whyKept(w);
  if (reason) return { path: w.path, removed: false, reason };
  const r = w.prunable
    ? git(w.checkout, ["worktree", "prune"])
    : git(w.checkout, ["worktree", "remove", w.path]);
  if (r.code !== 0)
    return {
      path: w.path,
      removed: false,
      reason: r.err.split("\n").pop() || "git refused",
    };
  // The label's folder goes with its last worktree (a folder that holds anything is refused, and stays).
  if (w.managed) {
    try {
      rmdirSync(path.dirname(w.path));
    } catch {
      /* it holds another repository's worktree */
    }
  }
  let branch: Removal["branch"] = "";
  // The branch goes only when git itself agrees it is merged (`-d`); a branch landed by another hash stays, named.
  if (w.branch.startsWith("agent/") && w.trunk) {
    const merged =
      git(w.checkout, ["merge-base", "--is-ancestor", w.branch, w.trunk])
        .code === 0;
    if (merged && git(w.checkout, ["branch", "-d", w.branch]).code === 0)
      branch = "deleted";
    else branch = "kept";
  }
  return { path: w.path, removed: true, reason: "", branch };
}

/** `remove`: a label (every repository's worktree of it) or a path. */
export function remove({
  cwd,
  target,
}: {
  cwd: string;
  target: string;
}): Removal[] {
  const all = listed(cwd);
  const abs = real(path.resolve(cwd, target));
  const picked = all.filter(
    (w) => real(w.path) === abs || (w.managed && w.label === target),
  );
  if (!picked.length)
    throw new WorktreeError(
      `no worktree is named \`${target}\` (hq worktree list shows them)`,
    );
  return picked.map(removeOne);
}

/** `prune`: the managed worktrees that hold nothing the trunk lacks and were untouched for `hours`. Dry run unless `write`. */
export function prune({
  cwd,
  write = false,
  hours = 24,
}: {
  cwd: string;
  write?: boolean;
  hours?: number;
}): Removal[] {
  const cutoff = Date.now() - hours * 3_600_000;
  const results: Removal[] = [];
  const all = listed(cwd);
  for (const w of all) {
    if (!w.managed) continue;
    const why = whyKept(w);
    if (why) results.push({ path: w.path, removed: false, reason: why });
    else if (w.touched > cutoff && !w.prunable)
      results.push({
        path: w.path,
        removed: false,
        reason: `touched in the last ${hours} hour(s)`,
      });
    else
      results.push(
        write
          ? removeOne(w)
          : { path: w.path, removed: false, reason: "", would: true },
      );
  }
  if (write)
    for (const repo of new Set(all.map((w) => w.checkout)))
      git(repo, ["worktree", "prune"]);
  return results;
}
