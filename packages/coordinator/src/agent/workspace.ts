// Where an agent works: the pod's repositories, its own worktrees of them, or a copy made for one conversation.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { COORDINATOR_BIN } from "./harnesses.ts";
import { redactLine } from "./text.ts";

const COPY_TIMEOUT_MS = 5 * 60_000;
/** The label of a conversation's first message that asks for a copy of the code of its own. */
export const COPY = Object.freeze({ label: "copy", own: "new" });

/** Where one conversation works. */
export interface Place {
  /** The folder that holds the repositories. */
  cwd: string;
  /** Where the coding agent itself is: the HQ when it is one of them, else `cwd`. */
  workDir: string;
  branch: string;
  /** The label of the worktrees made for this conversation alone, or null. */
  copy: string | null;
}

/**
 * The branch a linked git worktree is on, read from its two small files (its `.git` is a file that names the
 * worktree's own git directory, and that directory's `HEAD` names the branch): no git process.
 * `null` when `dir` is not a linked worktree; `""` when it is on no branch.
 */
function worktreeBranch(dir: string): string | null {
  try {
    const link = /^gitdir:\s*(.+)$/m.exec(
      readFileSync(path.join(dir, ".git"), "utf8"),
    )?.[1];
    if (!link) return null;
    const head = readFileSync(
      path.join(path.resolve(dir, link.trim()), "HEAD"),
      "utf8",
    ).trim();
    return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? "";
  } catch {
    return null;
  }
}

/** The folder a coding agent works in below `cwd`: the pod's HQ when it is one of its directories, else `cwd`. */
function workDirOf(cwd: string, hq: string): string {
  const inside = hq ? path.relative(cwd, hq) : "";
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside)
    ? hq
    : cwd;
}

/** The repositories under a folder: each child holding a `.git`. */
export function repositoriesIn(cwd: string): string[] {
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          !d.name.startsWith(".") &&
          existsSync(path.join(cwd, d.name, ".git")),
      )
      .map((d) => d.name)
      .sort()
      .slice(0, 50);
  } catch {
    return [];
  }
}

export class Workspace {
  /** Where the pod's repositories are: what is scanned, reported and shared. */
  readonly cwd: string;
  /** Where the coding agent works: its AGENTS.md, skills and settings are what the agent reads. */
  readonly workDir: string;
  /** Copies are made and removed one at a time: they share the repositories. */
  private copying: Promise<unknown> = Promise.resolve();

  constructor(cwd: string, hq: string) {
    this.cwd = cwd;
    this.workDir = workDirOf(cwd, hq);
  }

  repositories(): string[] {
    return repositoriesIn(this.cwd);
  }

  /** The checkouts a conversation's own copy is made of: the repositories here, or the one repository this is. */
  private checkouts(): string[] {
    const repos = this.repositories().map((r) => path.join(this.cwd, r));
    if (repos.length) return repos;
    return existsSync(path.join(this.cwd, ".git")) ? [this.cwd] : [];
  }

  /** Where the agent `label` works unless a conversation asked for a copy of its own. */
  ownPlace(label: string): Place {
    return {
      cwd: this.cwd,
      workDir: this.workDir,
      branch: `agent/${label}`,
      copy: null,
    };
  }

  /**
   * The repositories of a place that are linked git worktrees on its branch: `agent/<label>` (what `factory-start`
   * makes under `agents.chat.worktrees`), or the branch of a conversation's own copy.
   */
  worktreesOf(place: Place): string[] {
    return repositoriesIn(place.cwd).filter(
      (r) => worktreeBranch(path.join(place.cwd, r)) === place.branch,
    );
  }

  /**
   * What a conversation can work in, for the app: `main` (the pod's checkouts) or `own` (this agent's worktrees),
   * beside a new copy; null when no copy can be made.
   */
  copiesOf(label: string): "main" | "own" | null {
    if (!this.checkouts().length) return null;
    return this.worktreesOf(this.ownPlace(label)).length ? "own" : "main";
  }

  /**
   * Git worktrees for one conversation alone (`hq worktree add`, from the trunk), or the ones it has already: they are
   * named for the conversation's first message.
   */
  async copyFor(label: string, rootMessageId: string): Promise<Place> {
    const [first] = this.checkouts();
    if (!first)
      throw new Error("there is no git repository here to make a copy of");
    const digest = createHash("sha256").update(rootMessageId).digest("hex");
    const copy = `${label.slice(0, 31)}-${digest.slice(0, 8)}`;
    const single = first === this.cwd;
    const out = await this.runWorktree(first, [
      "add",
      copy,
      ...(single ? [] : ["--all"]),
      "--json",
    ]);
    // One line for each repository.
    const made: { path: string } = JSON.parse(out.trim().split("\n")[0]!);
    const cwd = single ? made.path : path.dirname(made.path);
    const hq =
      this.workDir === this.cwd
        ? ""
        : path.join(cwd, path.basename(this.workDir));
    return {
      cwd,
      workDir: hq && existsSync(hq) ? hq : cwd,
      branch: `agent/${copy}`,
      copy,
    };
  }

  /** Takes a copy away; one that holds work the trunk lacks is refused, and stays. */
  removeCopy(copy: string): Promise<string> {
    return this.runWorktree(this.checkouts()[0] ?? this.cwd, ["remove", copy]);
  }

  /** `hq worktree <args>` in a process of its own (it fetches), after the one before it. -> what it printed */
  private runWorktree(cwd: string, args: string[]): Promise<string> {
    const run = () =>
      new Promise<string>((resolve, reject) => {
        execFile(
          process.execPath,
          [COORDINATOR_BIN, "worktree", ...args],
          { cwd, timeout: COPY_TIMEOUT_MS, maxBuffer: 1 << 20 },
          (e, out, err) => {
            if (!e) return resolve(out);
            const why = err.trim().split("\n").pop() || e.message;
            reject(new Error(`the copy of the code: ${redactLine(why)}`));
          },
        );
      });
    const done = this.copying.then(run);
    this.copying = done.catch(() => {});
    return done;
  }
}
