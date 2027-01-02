// Two chat agents of one pod, one working in the pod's checkout and one in worktrees of its own
// (`agents.chat.worktrees`, made by images/bin/factory-start under `<root>/.worktrees/<label>/`).
// What the workspace shows for each agent is read from the directory the agent's runner starts in:
// its status per repository and its branch. Real git on folders, a real gateway, the runner's own
// reads; the coding agent itself is not started.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { contextText } from "@clankerlabs/coordinator/agent/prompt";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { standIn, git, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { client as http, fakeAcpEnv, testServer } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

/** The pod's shared root: `api` and `hq` cloned from folders that stand in for origin. */
function pod() {
  const base = tempDir("worktrees-");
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
  const trees = (label: string) => {
    const dest = path.join(base, ".worktrees", label);
    for (const name of ["api", "hq"])
      git(
        path.join(root, name),
        "worktree",
        "add",
        "-q",
        "-b",
        `agent/${label}`,
        path.join(dest, name),
        "HEAD",
      );
    return dest;
  };
  return { base, root, trees };
}

const contextOf = (r: AgentRunner, place = r.ownPlace) =>
  contextText(r.identity, r.workspace, place);

function runner(ws: string, agent: string, cwd: string, extra = {}) {
  const client = createClient(
    standIn({
      server: srv.url,
      workspace: ws,
      agent,
      root: cwd,
      token: "",
    }),
  );
  const r = new AgentRunner({
    client,
    cwd,
    stateDir: tempDir("worktrees-state-"),
    ...extra,
  });
  r.me = agent;
  return r;
}

test("each agent's status comes from the worktrees it works in: two agents, one repository, no mixing", async () => {
  const ws = "wtviews";
  const api = http(srv.url, ws);
  const p = pod();
  const label = "alice-codex";
  const tree = p.trees(label);
  for (const name of ["api", "hq"])
    assert.equal(
      (
        await api("PUT", `/repos/${name}?as=alice`, {
          url: `https://example.invalid/${name}.git`,
          branch: "main",
        })
      ).status,
      201,
    );

  const first = runner(ws, "alice.alice-claude", p.root);
  const second = runner(ws, "alice.alice-codex", tree, {
    hq: path.join(tree, "hq"),
  });

  // Each edits its own files: the first in the pod's checkout, the second in its worktree.
  writeFileSync(
    path.join(p.root, "api", "app.js"),
    "one\ntwo\nclaude was here\n",
  );
  writeFileSync(path.join(tree, "api", "app.js"), "one\nCODEX\n");
  writeFileSync(path.join(tree, "api", "notes.md"), "work\n");
  git(path.join(tree, "api"), "add", "notes.md");
  git(path.join(tree, "api"), "commit", "-q", "-m", "codex adds notes");

  await first.refreshRepos();
  await second.refreshRepos();
  assert.equal(
    (second.repos.api as Json).branch,
    "agent/alice-codex",
    "the second agent reads its own worktree",
  );
  assert.equal((second.repos.api as Json).ahead, 1, "with its own commit");
  assert.equal(
    (first.repos.api as Json).branch,
    "main",
    "the first reads the pod's checkout",
  );
  assert.equal(
    (first.repos.api as Json).ahead,
    0,
    "which has none of the second's commits",
  );

  // The agent's status of each worktree is read against the branch the workspace tracks: its own branch
  // is not "off-branch", it says where it is and how far it is from the tracked branch.
  const status = await second.client.repoStatus(second.workspace.cwd, {
    ownBranch: "agent/alice-codex",
  });
  assert.equal(status.api!.branch, "agent/alice-codex");
  assert.equal(status.api!.status, "ahead");
  assert.equal(status.api!.ahead, 1);
  assert.match(status.api!.detail!, /^on agent\/alice-codex, 1 not in main/);
  assert.equal(status.hq!.status, "synced");
  assert.equal(status.hq!.detail, "on agent/alice-codex");
  const plain = await first.client.repoStatus(first.workspace.cwd);
  assert.equal(plain.api!.status, "synced");
  assert.ok(plain.api!.dirty);

  // Without the agent's own branch named, and for any other branch, a checkout off the tracked branch is off-branch.
  assert.equal(
    (await second.client.repoStatus(second.workspace.cwd)).hq!.status,
    "off-branch",
  );
  assert.equal(
    (
      await second.client.repoStatus(second.workspace.cwd, {
        ownBranch: "agent/someone-else",
      })
    ).hq!.status,
    "off-branch",
  );
  // A plain checkout that is not on the tracked branch is still off-branch.
  git(path.join(p.root, "hq"), "checkout", "-q", "-b", "elsewhere");
  assert.equal(
    (await first.client.repoStatus(first.workspace.cwd)).hq!.status,
    "off-branch",
  );
});

test("the runner starts in the agent's own worktrees: its repositories are the worktrees, its HQ is the HQ's worktree, and it is told they are its own", async () => {
  const p = pod();
  const tree = p.trees("alice-agy");
  const mine = runner("wtcontext", "alice.alice-agy", tree, {
    hq: path.join(tree, "hq"),
  });
  assert.equal(mine.workspace.cwd, tree);
  assert.equal(
    mine.workDir,
    path.join(tree, "hq"),
    "the coding agent starts in the HQ's worktree",
  );
  assert.deepEqual(
    mine.workspace.repositories(),
    ["api", "hq"],
    "the worktrees are the repositories of its root",
  );
  assert.deepEqual(mine.workspace.worktreesOf(mine.ownPlace), ["api", "hq"]);
  const said = contextOf(mine);
  assert.match(said, /Your working directory is .*\/hq, the pod's HQ/);
  assert.match(
    said,
    /api, hq are your own git worktrees, on the branch agent\/alice-agy: change files there and commit there. To land, rebase on origin\/main and push HEAD:main \(that branch is yours alone and is never pushed\)/,
  );

  // The board's tools the coding agent starts (sync, publish) work on its own worktrees: their workspace
  // root is the folder that holds them, so a sync never moves the pod's shared checkouts.
  assert.equal(mine.childEnv().GATEWAY_ROOT, tree);

  // The agent that works in the pod's checkout is told nothing of the kind, and a worktree somebody
  // else made on another branch is not called its own.
  const shared = runner("wtcontext", "alice.alice-claude", p.root);
  assert.deepEqual(shared.workspace.worktreesOf(shared.ownPlace), []);
  assert.doesNotMatch(contextOf(shared), /your own git worktree/);
  assert.equal(
    shared.childEnv().GATEWAY_ROOT,
    process.env.GATEWAY_ROOT,
    "the agent in the pod's checkout keeps the pod's own root setting",
  );
  const other = p.trees("alice-other");
  const stranger = runner("wtcontext", "alice.alice-agy", other);
  assert.deepEqual(stranger.workspace.worktreesOf(stranger.ownPlace), []);
});

const FAKE = fileURLToPath(new URL("./fake-acp.ts", import.meta.url));

test("a conversation that asks for a new copy works in worktrees of its own; a reply and a restart find them, and they go only when they hold nothing", async () => {
  const ws = "wtcopies";
  const p = pod();
  const record = path.join(p.base, "record.jsonl");
  writeFileSync(record, "");
  Object.assign(
    process.env,
    fakeAcpEnv({
      FAKE_ACP_MODE: "say",
      FAKE_ACP_SAY: "Done.",
      FAKE_ACP_RECORD: record,
    }),
  );
  const as =
    (who: string) => async (method: string, url: string, body?: unknown) =>
      (
        await fetch(`${srv.url}/b/${ws}${url}`, {
          method,
          headers: {
            authorization: `Bearer ${who}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
        .text()
        .then(JSON.parse);
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  const alice = as("alice");
  const stateDir = tempDir("worktrees-state-");
  const start = async () => {
    const r = runner(ws, "alice.pod", p.root, {
      command: process.execPath,
      args: [FAKE],
      stateDir,
      hq: path.join(p.root, "hq"),
      pollWaitMs: 200,
      flushMs: 50,
    });
    const before = readFileSync(record);
    await r.start();
    // The session it asks for the models is not a conversation: the record leaves it out.
    await waitFor(async () => !r.asking, { timeoutMs: 15_000 });
    writeFileSync(record, before);
    return { r, loop: r.loop() };
  };
  const stop = async ({ r, loop }: { r: AgentRunner; loop: Promise<void> }) => {
    await r.stop();
    await loop.catch(() => {});
  };
  const opened = () =>
    readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((x) => /^session\/(new|load)$/.test(x.method));
  const ask = async (body: unknown) =>
    (await alice("POST", "/messages", body)).message;
  const done = (root: string, n = 1) =>
    waitFor(
      async () =>
        (
          await alice("GET", `/messages/${encodeURIComponent(root)}`)
        ).replies.filter(
          (m: { labels: { run: string } | null }) => m.labels?.run === "done",
        ).length >= n,
      { timeoutMs: 15_000 },
    );

  let a = await start();
  assert.equal(
    a.r.workspace.copiesOf(a.r.label),
    "main",
    "without a new copy it works in the pod's checkouts, and the app says so",
  );
  const plain = await ask({ channel: "team", text: "@alice/pod hello" });
  await done(plain.id);
  assert.equal(opened()[0].params.cwd, path.join(p.root, "hq"));

  const mine = await ask({
    channel: "team",
    text: "@alice/pod change it",
    labels: { copy: "new" },
  });
  await done(mine.id);
  const at = opened()[1].params.cwd;
  const copy = path.dirname(at);
  assert.match(
    copy,
    /shared\/\.worktrees\/pod-[0-9a-f]{8}$/,
    "a folder beside the checkouts, named after the conversation",
  );
  assert.equal(path.basename(at), "hq", "it starts in the HQ of its copy");
  const branch = `agent/${path.basename(copy)}`;
  for (const name of ["api", "hq"])
    assert.equal(
      git(path.join(copy, name), "branch", "--show-current"),
      branch,
    );
  const other = await ask({
    channel: "team",
    text: "@alice/pod another",
    labels: { copy: "new" },
  });
  await done(other.id);
  assert.notEqual(
    path.dirname(opened()[2].params.cwd),
    copy,
    "each conversation has its own",
  );

  // Another runner (the pod restarted) finds the same copy for a reply, with what is in it.
  writeFileSync(path.join(copy, "api", "notes.md"), "not committed\n");
  await stop(a);
  a = await start();
  await ask({ re: mine.id, text: "@alice/pod go on" });
  await done(mine.id, 2);
  assert.equal(path.dirname(opened()[3].params.cwd), copy);

  // Idle: the copy with work in it is refused and stays; the one that holds nothing goes, with its folder.
  const kept = await a.r.workspace.removeCopy(path.basename(copy)).then(
    () => "",
    (e) => e.message,
  );
  assert.ok(
    existsSync(path.join(copy, "api", "notes.md")),
    `the work is still there (${kept})`,
  );
  const empty = path.dirname(opened()[2].params.cwd);
  await a.r.workspace.removeCopy(path.basename(empty));
  assert.ok(!existsSync(empty));
  assert.equal(
    git(path.join(p.root, "api"), "status", "--porcelain"),
    "",
    "the pod's checkouts were never touched",
  );
  await stop(a);
});

test("a folder without a repository offers no copy, and one repository by itself gives a copy of that one", async () => {
  const none = runner("wtnone", "alice.pod", tempDir("no-repo-"));
  assert.equal(none.workspace.copiesOf(none.label), null);
  const p = pod();
  const one = runner("wtone", "alice.pod", path.join(p.root, "api"));
  assert.equal(one.workspace.copiesOf(one.label), "main");
  const place = await one.workPlaceOf(
    standIn({ id: "m1", labels: { copy: "new" } }),
    () => {},
  );
  assert.equal(path.basename(place.cwd), "api");
  assert.equal(git(place.cwd, "branch", "--show-current"), place.branch);
  assert.ok(
    !existsSync(path.join(path.dirname(place.cwd), "hq")),
    "only the repository it works in",
  );
  assert.match(contextOf(one, place), /api is your own git worktree/);
});
