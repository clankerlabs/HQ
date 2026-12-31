// A linked git worktree is a checkout to the coordinator: `.git` is a file there, not a folder, and
// the remotes, hooks and credential settings live in the repository the worktree was added from. What
// the client reads and does for it -- status, a sync that fetches, fast-forwards and publishes
// -- is the same as for a plain clone. Each case builds the same history twice, once as a plain clone
// and once as a linked worktree of another clone, and holds the two answers equal.
//
// Real git against a folder as origin, and a gateway that is a few lines of node:http on loopback in
// open mode. Nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  standIn,
  listen,
  tempDir,
  writeFiles,
  type Json,
} from "@clankerlabs/common/testing";
import { createClient } from "../src/client/client.ts";
import { readRepoStatus } from "../src/repositories/checkout.ts";
import type { SyncReport } from "../src/repositories/sync.ts";

// Fixed names and dates: the same commit made twice has the same id, so two layouts can be compared whole.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd: string | string | undefined, ...args: string[]) => {
  const date = "2026-01-01T00:00:00Z";
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim();
};
const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFiles(cwd, { [file]: text });
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
};

/** A folder of the test's own, with a bare origin holding `main` at one commit. */
function world() {
  const base = realpathSync(tempDir("worktree-"));
  const origin = path.join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const seed = path.join(base, "seed");
  git(base, "init", "-q", "-b", "main", seed);
  const c1 = commit(seed, "README.md", "one\n", "first");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  /** Origin moves on: what another member pushed. */
  const push = (file: string, text: string, message: string) => {
    const sha = commit(seed, file, text, message);
    git(seed, "push", "-q", "origin", "main");
    return sha;
  };
  /** `<root>/hello` as a plain clone on main. */
  const plain = () => {
    const root = path.join(
      base,
      `plain-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(root);
    git(root, "clone", "-q", "--branch", "main", origin, "hello");
    return { root, dir: path.join(root, "hello") };
  };
  /**
   * `<root>/hello` as a linked worktree of ANOTHER clone: that clone is parked on a branch of its own,
   * as it must be (a branch is checked out in one place at a time), and the worktree is on main.
   */
  const linked = () => {
    const root = path.join(
      base,
      `linked-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(root);
    const home = path.join(root, "home");
    mkdirSync(home);
    git(home, "clone", "-q", "--branch", "main", origin, "main-clone");
    const main = path.join(home, "main-clone");
    git(main, "checkout", "-q", "-b", "parked");
    git(main, "worktree", "add", "-q", path.join(root, "hello"), "main");
    return { root, dir: path.join(root, "hello"), main };
  };
  return {
    base,
    origin,
    seed,
    c1,
    push,
    plain,
    linked,
    done: () => rmSync(base, { recursive: true, force: true }),
  };
}

/** A gateway in open mode that holds one repository and records what the client posts to it. */
async function gateway(repo: Record<string, string>) {
  const seen = {
    heartbeats: [] as Json[],
    heads: [] as { sha: string; expect: string | null }[],
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
        : undefined;
      const send = (status: number, data: Record<string, unknown>) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const p = new URL(req.url!, "http://x").pathname;
      if (req.method === "GET" && p === "/w/ws/")
        return send(200, { repos: [repo] });
      if (
        req.method === "POST" &&
        /^\/w\/ws\/agents\/[^/]+\/heartbeat$/.test(p)
      ) {
        seen.heartbeats.push(body);
        return send(200, {});
      }
      if (req.method === "POST" && p === `/w/ws/repos/${repo.name}/head`) {
        seen.heads.push(body);
        repo.head = body.sha;
        return send(200, { changed: true, head: body.sha });
      }
      return send(404, { error: { code: "not_found" } });
    });
  });
  const { url } = await listen(server);
  const client = (root: string | string | undefined) =>
    createClient(
      standIn({
        server: url,
        workspace: "ws",
        agent: "tester.test",
        root,
        token: "",
        role: "",
      }),
    );
  return {
    seen,
    client,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("the linked worktree is a checkout of the shape the client expects: `.git` is a file, the checkout is complete", () => {
  const w = world();
  try {
    const l = w.linked();
    assert.ok(
      statSync(path.join(l.dir, ".git")).isFile(),
      "a linked worktree's .git is a file",
    );
    assert.ok(statSync(path.join(w.plain().dir, ".git")).isDirectory());
    assert.equal(git(l.dir, "rev-parse", "--is-inside-work-tree"), "true");
    assert.equal(git(l.dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  } finally {
    w.done();
  }
});

test("readRepoStatus answers for a worktree as for a plain clone: synced, ahead, behind, dirty, off-branch", async () => {
  const w = world();
  try {
    const p = w.plain();
    const l = w.linked();
    const both = async (repo: {
      name: string;
      branch: string;
      head?: string;
    }) => {
      const a = await readRepoStatus(p.dir, repo);
      const b = await readRepoStatus(l.dir, repo);
      assert.deepEqual(b, a);
      return b;
    };
    // Synced.
    let s = await both({ name: "hello", branch: "main", head: w.c1 });
    assert.equal(s.status, "synced");
    assert.equal(s.head, w.c1);
    // Dirty, and an unpushed commit.
    for (const d of [p.dir, l.dir]) {
      writeFileSync(path.join(d, "README.md"), "edited\n");
    }
    s = await both({ name: "hello", branch: "main", head: w.c1 });
    assert.equal(s.dirty, true);
    for (const d of [p.dir, l.dir]) git(d, "commit", "-q", "-am", "local");
    s = await both({ name: "hello", branch: "main", head: w.c1 });
    assert.equal(s.status, "ahead");
    assert.equal(s.ahead, 1);
    // Another member pushes: once fetched, both are diverged, and both say so.
    w.push("other.txt", "x\n", "theirs");
    for (const d of [p.dir, l.dir]) git(d, "fetch", "-q", "origin", "main");
    s = await both({ name: "hello", branch: "main" });
    assert.equal(s.status, "diverged");
    // The workspace tracks a branch the checkout is not on.
    s = await both({ name: "hello", branch: "release" });
    assert.equal(s.status, "off-branch");
    // The parked clone the worktree came from reads its own branch, not main's.
    const parked = await readRepoStatus(l.main, {
      name: "hello",
      branch: "main",
    });
    assert.equal(parked.status, "off-branch");
    assert.equal(parked.branch, "parked");
  } finally {
    w.done();
  }
});

test("syncOnce fetches, fast-forwards and publishes the same for a worktree as for a plain clone", async () => {
  const w = world();
  const repo = { name: "hello", url: w.origin, branch: "main", head: w.c1 };
  const gw = await gateway(repo);
  try {
    const p = w.plain();
    const l = w.linked();
    const c2 = w.push("two.txt", "2\n", "second");
    const out: Record<
      string,
      {
        report: SyncReport;
        published: { sha: string; expect: string | null }[];
      }
    > = {};
    for (const [label, layout] of [
      ["plain", p],
      ["linked", l],
    ] as const) {
      repo.head = w.c1; // the workspace still knows the first head
      gw.seen.heads.length = 0;
      out[label] = {
        report: await gw.client(layout.root).syncOnce(),
        published: gw.seen.heads.map(({ sha, expect }) => ({ sha, expect })),
      };
      assert.equal(
        git(layout.dir, "rev-parse", "HEAD"),
        c2,
        `${label}: fast-forwarded to origin's head`,
      );
      assert.ok(
        existsSync(path.join(layout.dir, "two.txt")),
        `${label}: the new file is in the working tree`,
      );
    }
    assert.deepEqual(out.linked, out.plain);
    assert.equal(out.linked!.report.hello!.status, "synced");
    assert.equal(out.linked!.report.hello!.head, c2);
    assert.deepEqual(out.linked!.published, [{ sha: c2, expect: w.c1 }]);
    // The heartbeat names the root the client works in, whichever layout it is.
    assert.ok(gw.seen.heartbeats.length >= 2);
  } finally {
    await gw.close();
    w.done();
  }
});

test("syncOnce on a worktree reports an unpushed commit as ahead and leaves it alone; a dirty tree blocks nothing it should not", async () => {
  const w = world();
  const repo = { name: "hello", url: w.origin, branch: "main", head: w.c1 };
  const gw = await gateway(repo);
  try {
    const p = w.plain();
    const l = w.linked();
    for (const d of [p.dir, l.dir]) {
      const mine = commit(d, "mine.txt", "m\n", "mine");
      writeFileSync(path.join(d, "README.md"), "dirty\n");
      assert.equal(git(d, "rev-parse", "HEAD"), mine);
    }
    const a = await gw.client(p.root).syncOnce();
    const b = await gw.client(l.root).syncOnce();
    assert.deepEqual(b, a);
    assert.equal(b.hello!.status, "ahead");
    assert.equal(b.hello!.dirty, true);
    assert.equal(
      readFileSync(path.join(l.dir, "README.md"), "utf8"),
      "dirty\n",
      "the edit is untouched",
    );
    assert.deepEqual(
      gw.seen.heads,
      [],
      "nothing newer on origin, nothing published",
    );
  } finally {
    await gw.close();
    w.done();
  }
});

test("syncOnce fetches into the repository the worktree shares, so the clone it came from sees the new remote ref too", async () => {
  const w = world();
  const repo = { name: "hello", url: w.origin, branch: "main", head: w.c1 };
  const gw = await gateway(repo);
  try {
    const l = w.linked();
    const c2 = w.push("two.txt", "2\n", "second");
    assert.notEqual(git(l.main, "rev-parse", "refs/remotes/origin/main"), c2);
    await gw.client(l.root).syncOnce();
    // One repository, one set of remote-tracking refs: the fetch in the worktree is the clone's fetch.
    assert.equal(git(l.main, "rev-parse", "refs/remotes/origin/main"), c2);
  } finally {
    await gw.close();
    w.done();
  }
});
