// Two chat agents of one pod, one working in the pod's checkout and one in worktrees of its own
// (`agents.chat.worktrees`, made by images/bin/factory-start under `<root>/.worktrees/<label>/`).
// What the workspace shows for each agent is read from the directory the agent's runner starts in:
// its status per repository and its branch. Real git on folders, a real gateway, the runner's own
// reads; the coding agent itself is not started.
import { execFileSync } from "node:child_process";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { client as http, testServer, tmp } from "./helpers.mjs";
import { createClient } from "@clankerlabs/coordinator/client";
import { AgentRunner } from "@clankerlabs/coordinator/agent";

let srv;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();

/** The pod's shared root: `api` and `hq` cloned from folders that stand in for origin. */
function pod() {
  const base = tmp("worktrees-");
  const root = path.join(base, "shared");
  mkdirSync(root);
  for (const name of ["api", "hq"]) {
    const origin = path.join(base, `${name}-origin.git`);
    const seed = path.join(base, `${name}-seed`);
    git(base, "init", "-q", "--bare", "-b", "main", origin);
    git(base, "init", "-q", "-b", "main", seed);
    writeFileSync(path.join(seed, "app.js"), "one\ntwo\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "first");
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "-q", "origin", "main");
    git(root, "clone", "-q", "--branch", "main", origin, name);
  }
  /** What `factory-start` makes for an agent after the first: a worktree of each checkout on `agent/<label>`. */
  const trees = (label) => {
    const dest = path.join(base, ".worktrees", label);
    for (const name of ["api", "hq"]) git(path.join(root, name), "worktree", "add", "-q", "-b", `agent/${label}`, path.join(dest, name), "HEAD");
    return dest;
  };
  return { base, root, trees };
}

function runner(ws, agent, cwd, extra = {}) {
  const client = createClient({ server: srv.url, workspace: ws, agent, root: cwd, token: "" });
  const r = new AgentRunner({ client, cwd, stateDir: tmp("worktrees-state-"), ...extra });
  r.me = agent;
  return r;
}

test("each agent's status comes from the worktrees it works in: two agents, one repository, no mixing", async () => {
  const ws = "wtviews";
  const api = http(srv.url, ws);
  const p = pod();
  const label = "alice-codex";
  const tree = p.trees(label);
  for (const name of ["api", "hq"]) assert.equal((await api("PUT", `/repos/${name}?as=alice`, { url: `https://example.invalid/${name}.git`, branch: "main" })).status, 201);

  const first = runner(ws, "alice.alice-claude", p.root);
  const second = runner(ws, "alice.alice-codex", tree, { hq: path.join(tree, "hq") });

  // Each edits its own files: the first in the pod's checkout, the second in its worktree.
  writeFileSync(path.join(p.root, "api", "app.js"), "one\ntwo\nclaude was here\n");
  writeFileSync(path.join(tree, "api", "app.js"), "one\nCODEX\n");
  writeFileSync(path.join(tree, "api", "notes.md"), "work\n");
  git(path.join(tree, "api"), "add", "notes.md");
  git(path.join(tree, "api"), "commit", "-q", "-m", "codex adds notes");

  await first.refreshRepos(true);
  await second.refreshRepos(true);
  assert.equal(second.repos.api.branch, "agent/alice-codex", "the second agent reads its own worktree");
  assert.equal(second.repos.api.ahead, 1, "with its own commit");
  assert.equal(first.repos.api.branch, "main", "the first reads the pod's checkout");
  assert.equal(first.repos.api.ahead, 0, "which has none of the second's commits");

  // The agent's status of each worktree is read against the branch the workspace tracks: its own branch
  // is not "off-branch", it says where it is and how far it is from the tracked branch.
  const status = await second.client.repoStatus(second.cwd, { ownBranch: "agent/alice-codex" });
  assert.equal(status.api.branch, "agent/alice-codex");
  assert.equal(status.api.status, "ahead");
  assert.equal(status.api.ahead, 1);
  assert.match(status.api.detail, /^on agent\/alice-codex, 1 not in main/);
  assert.equal(status.hq.status, "synced");
  assert.equal(status.hq.detail, "on agent/alice-codex");
  const plain = await first.client.repoStatus(first.cwd);
  assert.equal(plain.api.status, "synced");
  assert.ok(plain.api.dirty);

  // Without the agent's own branch named, and for any other branch, a checkout off the tracked branch is off-branch.
  assert.equal((await second.client.repoStatus(second.cwd)).hq.status, "off-branch");
  assert.equal((await second.client.repoStatus(second.cwd, { ownBranch: "agent/someone-else" })).hq.status, "off-branch");
  // A plain checkout that is not on the tracked branch is still off-branch.
  git(path.join(p.root, "hq"), "checkout", "-q", "-b", "elsewhere");
  assert.equal((await first.client.repoStatus(first.cwd)).hq.status, "off-branch");
});

test("the runner starts in the agent's own worktrees: its repositories are the worktrees, its HQ is the HQ's worktree, and it is told they are its own", async () => {
  const p = pod();
  const tree = p.trees("alice-agy");
  const mine = runner("wtcontext", "alice.alice-agy", tree, { hq: path.join(tree, "hq") });
  assert.equal(mine.cwd, tree);
  assert.equal(mine.workDir, path.join(tree, "hq"), "the coding agent starts in the HQ's worktree");
  assert.deepEqual(mine.repositories(), ["api", "hq"], "the worktrees are the repositories of its root");
  assert.deepEqual(mine.ownWorktrees(mine.repositories()), ["api", "hq"]);
  const said = mine.context();
  assert.match(said, /Your working directory is .*\/hq, the pod's HQ/);
  assert.match(said, /api, hq are your own git worktrees, on the branch agent\/alice-agy: change files there and commit there. To land, rebase on origin\/main and push HEAD:main \(that branch is yours alone and is never pushed\)/);

  // The board's tools the coding agent starts (sync, publish) work on its own worktrees: their workspace
  // root is the folder that holds them, so a sync never moves the pod's shared checkouts.
  assert.equal(mine.childEnv().GATEWAY_ROOT, tree);

  // The agent that works in the pod's checkout is told nothing of the kind, and a worktree somebody
  // else made on another branch is not called its own.
  const shared = runner("wtcontext", "alice.alice-claude", p.root);
  assert.deepEqual(shared.ownWorktrees(shared.repositories()), []);
  assert.doesNotMatch(shared.context(), /your own git worktree/);
  assert.equal(shared.childEnv().GATEWAY_ROOT, process.env.GATEWAY_ROOT, "the agent in the pod's checkout keeps the pod's own root setting");
  const other = p.trees("alice-other");
  const stranger = runner("wtcontext", "alice.alice-agy", other);
  assert.deepEqual(stranger.ownWorktrees(stranger.repositories()), []);
});
