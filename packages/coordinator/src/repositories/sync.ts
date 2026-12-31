// Keeping the checkouts under a root in step with the workspace: clone, fetch, fast-forward, and telling the
// workspace a head it does not know yet. Never a merge, a rebase or a reset: what cannot be fast-forwarded is reported.
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { CheckoutState } from "./checkout.ts";
import {
  currentHead,
  firstLine,
  git,
  hasCommit,
  isAncestor,
  remoteHead,
  shortSha,
  tryGit,
} from "./git.ts";
import { GatewayError, stopIfCancelled } from "../client/http.ts";
import { transition } from "../../../common/src/core/lifecycle.ts";
import { repoHeadLifecycle } from "./repo-head-lifecycle.ts";
import { branchProblem, repoNameProblem, repoUrlProblem } from "./repo-spec.ts";
import type {
  Answer,
  Refusal,
  Repository,
  WorkspaceState,
} from "../client/wire.ts";

/** What the sync asks of the workspace. */
export interface SyncServer {
  /** The server is on this machine: a folder is then a repository's address too. */
  local: boolean;
  state(): Promise<WorkspaceState>;
  heartbeat(report: SyncReport): Promise<Answer>;
  /** Tells the workspace the head of a repository; `expect` is the head the workspace is believed to be at. */
  postHead(
    repo: string,
    head: {
      sha: string;
      message: string | null;
      expect: string | null;
      force: boolean;
    },
  ): Promise<Answer>;
}

export type SyncedRepo = CheckoutState & { publishError?: string };
export type SyncReport = Record<string, SyncedRepo>;

interface PublishedHead {
  head: string;
  changed: boolean;
  provenance?: unknown;
}
type HeadRelation = "ahead" | "same" | "behind" | "diverged";
type HeadState = (typeof repoHeadLifecycle)["initial"];
type HeadEvent = (typeof repoHeadLifecycle)["events"][number];

export class RepositorySync {
  private readonly root: string;
  private readonly server: SyncServer;
  private readonly log: (line: string) => void;
  /** How each repository's head stands against the workspace's, as last read: whether a sync may publish. */
  private readonly heads = new Map<string, HeadState>();

  constructor(root: string, server: SyncServer, log: (line: string) => void) {
    this.root = root;
    this.server = server;
    this.log = log;
  }

  private moveHead(name: string, event: HeadEvent) {
    const r = transition(
      repoHeadLifecycle,
      this.heads.get(name) ?? repoHeadLifecycle.initial,
      event,
    );
    if (r.ok) this.heads.set(name, r.state);
    return r;
  }

  /** Why nothing is done with a repository as the server describes it. The name first: it becomes a folder. */
  private problemOf(repo: Repository): string | null {
    return (
      repoNameProblem(repo.name) ||
      repoUrlProblem(repo.url, { local: this.server.local }) ||
      branchProblem(repo.branch)
    );
  }

  /** Syncs every repository once, publishes the newer heads, and reports it all in a heartbeat. */
  async syncOnce(): Promise<SyncReport> {
    const { repos } = await this.server.state();
    const report: SyncReport = {};
    for (const repo of repos) {
      stopIfCancelled();
      const { state, newerHead } = await this.syncRepo(repo);
      if (newerHead) await this.publishNewer(repo, newerHead, state);
      // A name the server sent is a key here: defined, never assigned (`__proto__` is a name too).
      Object.defineProperty(report, String(repo.name), {
        value: state,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.log(
        `${repo.name}: ${state.status}${state.dirty ? " (dirty)" : ""}${state.detail ? ` - ${state.detail}` : ""}`,
      );
    }
    const beat = await this.server.heartbeat(report);
    if (!beat.ok) this.log(`heartbeat failed: ${beat.status}`);
    return report;
  }

  /** One repository. `newerHead` is a head of origin that descends from the workspace's: it may be published. */
  private async syncRepo(
    repo: Repository,
  ): Promise<{ state: SyncedRepo; newerHead?: string }> {
    const state: SyncedRepo = {
      head: null,
      branch: null,
      dirty: false,
      status: "unknown",
      detail: null,
    };
    let newerHead: string | undefined;
    const ended = (status: SyncedRepo["status"], detail = state.detail) => ({
      state: { ...state, status, detail },
      newerHead,
    });
    try {
      const problem = this.problemOf(repo);
      if (problem)
        return ended(
          "error",
          `not syncing ${JSON.stringify(String(repo.name))}: ${problem}`,
        );
      const dir = path.join(this.root, repo.name);
      if (!existsSync(path.join(dir, ".git"))) {
        if (existsSync(dir) && readdirSync(dir).length)
          return ended("error", `${dir} exists and is not a git repo`);
        await this.clone(repo, dir);
      }
      // A head is published only from a fetch that worked: after a failed one the remote-tracking
      // ref is whatever it was, and may be older than what the workspace already knows.
      let fetched = true;
      try {
        await fetchBranch(dir, repo.branch);
      } catch (e) {
        fetched = false;
        state.detail = `fetch failed: ${firstLine(e)}`;
      }
      const remote = await remoteHead(dir, repo.branch);
      Object.assign(state, await currentHead(dir));
      const { head } = state;
      state.dirty =
        (await tryGit(dir, "status", "--porcelain", "--untracked-files=no")) !==
        "";
      if (remote && !fetched) this.moveHead(repo.name, "fetch_failed");
      else if (remote && (await this.mayPublish(dir, repo, remote)))
        newerHead = remote;

      const target = await targetCommit(dir, repo.head, remote);
      if (!target)
        return ended(
          "error",
          state.detail || "no remote branch and no known head",
        );
      if (state.branch !== repo.branch)
        return ended(
          "off-branch",
          `checked out ${state.branch}, workspace tracks ${repo.branch}`,
        );
      if (head === target) return ended("synced");
      if (head && (await isAncestor(dir, target, head))) {
        const n = await tryGit(dir, "rev-list", "--count", `${target}..HEAD`);
        return ended("ahead", `${n} unpushed commit(s)`);
      }
      if (!head || !(await isAncestor(dir, head, target)))
        return ended(
          "diverged",
          `local ${shortSha(head)} and target ${shortSha(target)} have both moved; rebase or merge by hand`,
        );
      try {
        await git(dir, "merge", "--ff-only", "--quiet", target);
      } catch (e) {
        return ended("blocked", `fast-forward refused: ${firstLine(e)}`);
      }
      const n = await tryGit(dir, "rev-list", "--count", `${head}..${target}`);
      this.log(
        `${repo.name}: fast-forwarded ${shortSha(head)} -> ${shortSha(target)} (${n} commit(s))`,
      );
      state.head = target;
      return ended("synced");
    } catch (e) {
      return { state: { ...state, status: "error", detail: firstLine(e) } };
    }
  }

  private async clone(repo: Repository, dir: string): Promise<void> {
    this.log(`${repo.name}: cloning ${repo.url} (${repo.branch})`);
    await git(
      this.root,
      "clone",
      "--quiet",
      "--branch",
      repo.branch,
      "--end-of-options",
      repo.url,
      dir,
    );
  }

  private async mayPublish(
    dir: string,
    repo: Repository,
    remote: string,
  ): Promise<boolean> {
    const seen = await headRelation(dir, repo.head, remote);
    const next = this.moveHead(repo.name, seen);
    if (next.ok && next.effects.includes("publish"))
      return remote !== repo.head;
    if (seen === "behind" || seen === "diverged")
      this.log(
        `${repo.name}: origin/${repo.branch} is ${seen} the workspace's head ${shortSha(repo.head)}: not publishing it`,
      );
    return false;
  }

  /** Publishes a head a sync found. A failure is in the report, and the next repository still goes. */
  private async publishNewer(
    repo: Repository,
    sha: string,
    state: SyncedRepo,
  ): Promise<void> {
    const r = await this.postHead(repo, sha).catch(
      (e): Answer => ({
        ok: false,
        status: 0,
        data: { error: { message: firstLine(e) } },
      }),
    );
    const refusal = (r.data ?? {}) as Refusal;
    if (r.ok) {
      if ((r.data as PublishedHead).changed)
        this.log(`${repo.name}: published head ${shortSha(sha)}`);
    } else if (r.status === 409) {
      // The head moved since this sync read it: whoever moved it saw something newer. Read again next time.
      this.moveHead(repo.name, "moved");
      this.log(
        `${repo.name}: the head moved meanwhile (${refusal.code ?? 409}); not overwriting it`,
      );
    } else {
      const { code, error } = refusal;
      const inner = typeof error === "object" ? error : undefined;
      const why = code ?? inner?.code ?? inner?.message ?? "";
      state.publishError = `${r.status || "offline"} ${why}`.trim();
      this.log(
        `${repo.name}: the workspace did not take the head (${state.publishError})`,
      );
    }
  }

  /**
   * The workspace refuses when its head moved since this client read it, so a view that is out of date never
   * overwrites a newer one. `force` is a person saying the move back is meant.
   */
  private async postHead(
    repo: Repository,
    sha: string,
    force = false,
  ): Promise<Answer> {
    const dir = path.join(this.root, repo.name);
    return this.server.postHead(repo.name, {
      sha,
      message: await tryGit(dir, "log", "-1", "--format=%s", sha),
      expect: repo.head ?? null,
      force,
    });
  }

  /** After `git push`: fetches, and tells the workspace the remote head of each repository. */
  async publish(names: string[] = [], { force = false } = {}) {
    const { repos } = await this.server.state();
    const out = [];
    for (const name of names.length ? names : repos.map((r) => r.name)) {
      stopIfCancelled();
      const repo = repos.find((r) => r.name === name);
      if (!repo) throw new Error(`no such repo in workspace: ${name}`);
      const problem = this.problemOf(repo);
      if (problem) throw new Error(`${name}: ${problem}`);
      const dir = path.join(this.root, name);
      await fetchBranch(dir, repo.branch).catch((e) => {
        throw new Error(`${name}: fetch failed: ${firstLine(e)}`);
      });
      const sha = await remoteHead(dir, repo.branch);
      if (!sha)
        throw new Error(`${name}: origin/${repo.branch} not found; push first`);
      if (!force) {
        const seen = await headRelation(dir, repo.head, sha);
        this.moveHead(name, seen);
        if (seen === "behind" || seen === "diverged")
          throw new Error(
            `${name}: origin/${repo.branch} (${shortSha(sha)}) does not descend from the head the workspace knows (${shortSha(repo.head)}): ${seen === "behind" ? "it is behind it" : "they have diverged"}. Fetch again, or \`hq pod publish ${name} --force\` if going back is what you mean`,
          );
      }
      const r = await this.postHead(repo, sha, force);
      if (!r.ok) throw new GatewayError(r.status, r.data);
      const { head, changed, provenance = null } = r.data as PublishedHead;
      out.push({ repo: name, head, changed, provenance });
    }
    return out;
  }
}

const fetchBranch = (dir: string, branch: string) =>
  git(dir, "fetch", "--quiet", "--end-of-options", "origin", branch);

/**
 * What `sha` (origin's head) is to the workspace's: ahead (it descends from it, or the workspace has none), same,
 * behind (an ancestor of it) or diverged (neither, or the workspace's head is not in this clone at all, after a
 * fetch that worked: origin no longer has it).
 */
async function headRelation(
  dir: string,
  known: string | null | undefined,
  sha: string,
): Promise<HeadRelation> {
  if (!known) return "ahead";
  if (known === sha) return "same";
  if (!(await hasCommit(dir, known))) return "diverged";
  if (await isAncestor(dir, known, sha)) return "ahead";
  if (await isAncestor(dir, sha, known)) return "behind";
  return "diverged";
}

/** The commit a checkout should be at: origin's, unless the workspace knows one that origin's does not descend from. */
async function targetCommit(
  dir: string,
  known: string | null | undefined,
  remote: string | null,
): Promise<string | null> {
  if (!remote || !known) return remote ?? known ?? null;
  const keepKnown =
    (await hasCommit(dir, known)) && !(await isAncestor(dir, known, remote));
  return keepKnown ? known : remote;
}
