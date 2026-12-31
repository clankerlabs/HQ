// What a pod's chat agent reports about its repositories (read only) and its
// own log (its owner's alone).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { client, testServer } from "./helpers.mjs";
import { readRepoStatus } from "@clankerlabs/coordinator/client";
import { redactLine } from "@clankerlabs/coordinator/agent";

const git = (dir, ...args) =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();

function repoPair() {
  const root = mkdtempSync(path.join(tmpdir(), "gw-status-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  git(work, "checkout", "-q", "-b", "main");
  writeFileSync(path.join(work, "a"), "1");
  git(work, "add", "a");
  git(work, "commit", "-q", "-m", "one");
  git(work, "push", "-q", "origin", "main");
  return { root, origin, work };
}

test("readRepoStatus reads and never writes: synced, dirty, ahead, behind, diverged, off-branch, missing", async () => {
  const { root, work } = repoPair();
  let s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.status, "synced");
  assert.equal(s.dirty, false);
  assert.equal(s.branch, "main");
  const head1 = s.head;

  writeFileSync(path.join(work, "a"), "2");
  s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.dirty, true);
  assert.match(s.detail, /1 changed file/);

  git(work, "commit", "-q", "-am", "two");
  s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.status, "ahead");
  assert.match(s.detail, /1 unpushed/);
  assert.deepEqual(
    [s.ahead, s.behind],
    [1, 0],
    "the counts are numbers, not just words in the detail",
  );

  // another clone pushes; after a fetch this one is behind
  const other = path.join(root, "other");
  git(root, "clone", "-q", path.join(root, "origin.git"), other);
  git(work, "push", "-q", "origin", "main");
  writeFileSync(path.join(other, "b"), "x");
  git(other, "pull", "-q", "origin", "main");
  git(other, "add", "b");
  git(other, "commit", "-q", "-m", "three");
  git(other, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");
  s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.status, "behind");
  assert.deepEqual([s.ahead, s.behind], [0, 1]);
  const headBefore = git(work, "rev-parse", "HEAD");
  assert.equal(s.head, headBefore, "nothing was merged");
  git(work, "commit", "-q", "--allow-empty", "-m", "local");
  s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.status, "diverged");
  assert.deepEqual([s.ahead, s.behind], [1, 1]);

  // the workspace's head, known locally and ahead of this checkout: behind
  git(work, "reset", "-q", "--hard", head1);
  const remoteHead = git(work, "rev-parse", "origin/main");
  s = await readRepoStatus(work, { branch: "main", head: remoteHead });
  assert.equal(s.status, "behind");

  git(work, "checkout", "-q", "-b", "feature");
  s = await readRepoStatus(work, { branch: "main" });
  assert.equal(s.status, "off-branch");
  s = await readRepoStatus(path.join(root, "nope"), { branch: "main" });
  assert.equal(s.status, "missing");
});

test("a log line never carries a credential", () => {
  assert.equal(
    redactLine("Authorization: Bearer cbt_abcdefghijklmnop"),
    "Authorization: Bearer [redacted]",
  );
  assert.equal(
    redactLine("token ghp_1234567890abcdef here"),
    "token ghp_[redacted] here",
  );
  assert.equal(
    redactLine("key sk-ant-api03-abcdefghijklmnop"),
    "key sk-[redacted]",
  );
  assert.equal(
    redactLine("https://x/cb?code=abc123&state=zz"),
    "https://x/cb?code=[redacted]&state=[redacted]",
  );
  assert.equal(redactLine("x".repeat(600)).length, 500);
});

let srv;
let api;
before(async () => {
  srv = await testServer();
  api = client(srv.url, "statusws");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

test("an agent's heartbeat carries its repositories (everyone sees) and its log (its owner reads)", async () => {
  await api("PUT", "/repos/api?as=alice", {
    url: "https://github.com/acme/api",
    branch: "main",
  });
  let r = await api("POST", "/agents/alice.pod/heartbeat?as=alice.pod", {
    info: { harness: "claude" },
    repos: {
      api: {
        head: "a".repeat(40),
        branch: "main",
        dirty: true,
        status: "ahead",
        detail: "1 unpushed, 2 changed file(s)",
      },
    },
    log: [
      { at: Date.now(), line: "answering as alice.pod" },
      { at: Date.now(), line: "run done" },
    ],
  });
  assert.equal(r.status, 200);
  r = await api("GET", "?as=bob");
  const a = r.data.agents.find((x) => x.id === "alice.pod");
  assert.equal(a.repos.api.status, "ahead");
  assert.equal(a.repos.api.dirty, true);

  r = await api("GET", "/agents/alice.pod/log?as=alice");
  assert.deepEqual(
    r.data.lines.map((l) => l.line),
    ["answering as alice.pod", "run done"],
  );
  r = await api("GET", "/agents/alice.pod/log?as=alice.pod");
  assert.equal(r.status, 200);
  r = await api("GET", "/agents/alice.pod/log?as=bob");
  assert.equal(r.status, 403, "bob does not read alice's agent's log");
  // ?after= pages forward
  const last = (
    await api("GET", "/agents/alice.pod/log?as=alice")
  ).data.lines.at(-1).id;
  await api("POST", "/agents/alice.pod/heartbeat?as=alice.pod", {
    log: [{ line: "next" }],
  });
  r = await api("GET", `/agents/alice.pod/log?as=alice&after=${last}`);
  assert.deepEqual(
    r.data.lines.map((l) => l.line),
    ["next"],
  );
  // capped
  for (let i = 0; i < 12; i += 1) {
    await api("POST", "/agents/alice.pod/heartbeat?as=alice.pod", {
      log: Array.from({ length: 50 }, (_, j) => ({ line: `l${i}-${j}` })),
    });
  }
  r = await api("GET", "/agents/alice.pod/log?as=alice&limit=1000");
  assert.equal(r.data.lines.length, 500);
  assert.equal(r.data.lines.at(-1).line, "l11-49");
});
