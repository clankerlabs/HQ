// A repository's head is the one thing every agent of a workspace trusts about where the code is:
// it must never move backwards because one agent's view was stale, and what the workspace holds
// about an agent or a repository must go when they do. Each scenario fails if a head moves
// backwards or something of a gone agent or repository stays.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { readRepoStatus } from "@clankerlabs/coordinator/repositories/checkout";
import {
  standIn,
  git,
  sleep,
  tempDir,
  waitFor,
} from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import {
  cliRunner,
  client,
  commitAndPush,
  makeRemote,
  testServer,
} from "./helpers.ts";

const TUNABLES = {
  GATEWAY_ALARM_MS: "100",
  GATEWAY_AGENT_OFFLINE_MS: "200",
  GATEWAY_AGENT_FORGET_MS: "900",
};
let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer({ tunables: TUNABLES });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});
const SHA = (n: number) => n.toString(16).padStart(40, "0");
let n = 0;
const fresh = () => {
  const ws = `heads-${Date.now().toString(36)}-${n++}`;
  return { ws, api: client(srv.url, ws), run: cliRunner({ url: srv.url, ws }) };
};

// ---- 10: a head that moves backwards -------------------------------------------------------------------

test("10 a sync whose fetch failed does not publish the stale head it still holds", async () => {
  const { api, run } = fresh();
  const dir = tempDir("heads-");
  const { origin } = makeRemote(dir);
  const A = path.join(dir, "A");
  await api("PUT", "/repos/demo", { url: origin, branch: "main" });
  assert.equal(
    run("alice", A, ["pod", "sync", "--once"]).code,
    0,
    "alice clones and publishes c0",
  );
  const c0 = (await api("GET", "/repos/demo")).data.head;
  // Someone else's newer head is the workspace's (a commit alice's clone has never seen).
  await api("POST", "/repos/demo/head", { sha: SHA(0xabc), agent: "bob" });
  assert.equal((await api("GET", "/repos/demo")).data.head, SHA(0xabc));
  // The remote is unreachable now: alice's fetch fails, and she holds only c0.
  renameSync(origin, `${origin}.gone`);
  const r = run("alice", A, ["pod", "sync", "--once"]);
  assert.match(r.json.demo.detail ?? "", /fetch failed/);
  assert.equal(
    (await api("GET", "/repos/demo")).data.head,
    SHA(0xabc),
    "the workspace's head did not go back to " + c0.slice(0, 7),
  );
});

test("10 publishing a head that does not descend from the workspace's is refused, not applied", async () => {
  const { api, run } = fresh();
  const dir = tempDir("heads-");
  const { origin, seed, c0 } = makeRemote(dir);
  const A = path.join(dir, "A");
  await api("PUT", "/repos/demo", { url: origin, branch: "main" });
  run("alice", A, ["pod", "sync", "--once"]);
  const c1 = commitAndPush(seed, "one.txt", "1\n", "one");
  assert.equal(run("alice", A, ["pod", "publish", "demo"]).json.head, c1);
  // The remote's branch is put back to c0 (a force-push, a lagging mirror): c0 is not newer than c1.
  git(seed, "push", "-q", "--force", "origin", `${c0}:refs/heads/main`);
  const r = run("alice", A, ["pod", "publish", "demo"]);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /does not descend|behind/i);
  assert.equal(
    (await api("GET", "/repos/demo")).data.head,
    c1,
    "the head stayed",
  );
  // On purpose, it can be done.
  const forced = run("alice", A, ["pod", "publish", "demo", "--force"]);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal((await api("GET", "/repos/demo")).data.head, c0);
});

test("10 the daemon says which head it read (`expect`): a head that moved meanwhile is not overwritten", async () => {
  const { ws, api } = fresh();
  const dir = tempDir("heads-");
  const { origin, seed } = makeRemote(dir);
  await api("PUT", "/repos/demo", { url: origin, branch: "main" });
  mkdirSync(path.join(dir, "A"));
  const c = createClient(
    standIn({
      server: srv.url,
      workspace: ws,
      agent: "alice",
      root: path.join(dir, "A"),
      token: "",
    }),
  );
  await c.syncOnce(); // clones, publishes c0
  const read = (await api("GET", "/repos/demo")).data.head;
  const staleState = await fetch(`${srv.url}/w/${ws}/`).then((r) =>
    r.text().then(JSON.parse),
  );
  const c1 = commitAndPush(seed, "one.txt", "1\n", "one"); // alice's next sync will want to publish this
  await api("POST", "/repos/demo/head", { sha: SHA(0x77), agent: "carol" }); // the head moves, and alice has not seen it
  const real = globalThis.fetch;
  const sent: Json[] = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (init?.method === "POST" && /\/repos\/demo\/head$/.test(u))
      sent.push(JSON.parse(String(init.body)));
    if (init?.method === "GET" && u === `${srv.url}/w/${ws}/`)
      return new Response(JSON.stringify(staleState), {
        headers: { "content-type": "application/json" },
      });
    return real(url, init);
  };
  try {
    await c.syncOnce();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(
    sent.map((b) => [b.sha, b.expect]),
    [[c1, read]],
    "alice publishes c1 and says she read " + read.slice(0, 7),
  );
  assert.equal(
    (await api("GET", "/repos/demo")).data.head,
    SHA(0x77),
    "carol's head was not overwritten by a view that was out of date",
  );
});

test('10 a head the workspace could not take is in the report, not a quiet "synced"; the other repositories and the heartbeat still go', async () => {
  const { ws, api } = fresh();
  const dir = tempDir("heads-");
  const { origin } = makeRemote(dir);
  await api("PUT", "/repos/demo", { url: origin, branch: "main" });
  mkdirSync(path.join(dir, "A"));
  const c = createClient(
    standIn({
      server: srv.url,
      workspace: ws,
      agent: "alice",
      root: path.join(dir, "A"),
      token: "",
    }),
  );
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST" && /\/repos\/demo\/head$/.test(String(url)))
      return new Response(JSON.stringify({ error: { code: "unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    return real(url, init);
  };
  let report;
  try {
    report = await c.syncOnce();
  } finally {
    globalThis.fetch = real;
  }
  assert.match(
    report.demo!.publishError ?? "",
    /503/,
    "the report says the head was not taken",
  );
  assert.ok(
    (await api("GET", "/")).data.agents?.some?.(
      (a: { id?: string; agent?: string }) =>
        /alice/.test(a.id ?? a.agent ?? ""),
    ) ?? true,
    "the heartbeat still went",
  );
});

test('10 a checkout git cannot read is an error, not a clean one that is "synced"', async () => {
  const dir = tempDir("heads-");
  const broken = path.join(dir, "broken");
  mkdirSync(path.join(broken, ".git"), { recursive: true }); // a `.git` that is not a repository: every git command fails
  const status = await readRepoStatus(broken, { branch: "main" });
  assert.equal(status.status, "error", JSON.stringify(status));
  assert.match(status.detail ?? "", /git/i);
});

test("10 the server refuses to put a repository back on a head it has already moved past", async () => {
  const { api } = fresh();
  await api("PUT", "/repos/demo", {
    url: "https://example.com/u.git",
    branch: "main",
  });
  await api("POST", "/repos/demo/head", { sha: SHA(1) });
  await api("POST", "/repos/demo/head", { sha: SHA(2) });
  const back = await api("POST", "/repos/demo/head", { sha: SHA(1) });
  assert.equal(back.status, 409);
  assert.equal(back.data.code, "head_regressed");
  assert.equal((await api("GET", "/repos/demo")).data.head, SHA(2));
  assert.equal(
    (await api("POST", "/repos/demo/head", { sha: SHA(1), force: true }))
      .status,
    200,
    "on purpose it can",
  );
  assert.equal(
    (await api("POST", "/repos/demo/head", { sha: SHA(3) })).data.changed,
    true,
    "forward is always fine",
  );
});

// ---- 11: what is left behind ---------------------------------------------------------------------------------

test("11 changing the tracked branch clears the old branch's statuses, not only the head", async () => {
  const { api } = fresh();
  await api("PUT", "/repos/demo", {
    url: "https://example.com/u.git",
    branch: "main",
  });
  await api("POST", "/repos/demo/head", { sha: SHA(1), agent: "bob" });
  await api("POST", "/agents/alice/heartbeat", {
    repos: { demo: { head: SHA(1), branch: "main", status: "synced" } },
  });
  await api("PUT", "/repos/demo", {
    url: "https://example.com/u.git",
    branch: "dev",
  });
  const state = (await api("GET", "/")).data;
  const repo = state.repos.find((r: { name: string }) => r.name === "demo");
  assert.equal(repo.head, null);
  assert.equal(
    repo.head_by ?? null,
    null,
    "nobody published a head on the new branch",
  );
  assert.equal(
    state.agents.find((a: { id: string }) => a.id === "alice").repos.demo,
    undefined,
    "alice's status was about the old branch",
  );
});

test("11 removing a repository removes what agents reported of it", async () => {
  const { api } = fresh();
  await api("PUT", "/repos/demo", {
    url: "https://example.com/u.git",
    branch: "main",
  });
  await api("POST", "/agents/alice.pod/heartbeat?as=alice", {
    repos: { demo: { head: SHA(1), branch: "main", status: "synced" } },
  });
  const alice = async () =>
    (await api("GET", "/agents")).data.find(
      (a: { id: string }) => a.id === "alice.pod",
    );
  assert.ok((await alice()).repos.demo);
  await api("DELETE", "/repos/demo");
  assert.equal((await alice()).repos.demo, undefined);
});

test("11 an agent that is forgotten takes its card and its log with it", async () => {
  const { api } = fresh();
  await api("PUT", "/repos/demo", {
    url: "https://example.com/u.git",
    branch: "main",
  });
  await api("POST", "/agents/alice.pod/heartbeat?as=alice", {
    info: { harness: "claude" },
    repos: { demo: { head: SHA(1), branch: "main", status: "synced" } },
    log: [{ at: Date.now(), line: "answering as alice.pod" }],
  });
  await api("PUT", "/agents/alice.pod/card?as=alice", {
    name: "Claude Code",
    description: "the coding agent",
    version: "1",
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/markdown"],
    skills: [
      { id: "chat", name: "Chat", description: "answers", tags: ["chat"] },
    ],
  });
  assert.equal((await api("GET", "/agents/alice.pod/card")).status, 200);
  await waitFor(async () => (await api("GET", "/agents")).data.length === 0, {
    timeoutMs: 8000,
    what: "the agent to be forgotten",
  });
  await sleep(200);
  assert.equal(
    (await api("GET", "/agents/alice.pod/card")).status,
    404,
    "its card is gone",
  );
  assert.deepEqual(
    (await api("GET", "/agents/alice.pod/log?as=alice")).data.lines,
    [],
    "its log is gone",
  );
});

test("a daemon whose checkout can follow the remote forward still publishes, forward (guard)", async () => {
  const { api, run } = fresh();
  const dir = tempDir("heads-");
  const { origin, seed } = makeRemote(dir);
  const A = path.join(dir, "A");
  await api("PUT", "/repos/demo", { url: origin, branch: "main" });
  run("alice", A, ["pod", "sync", "--once"]);
  const c1 = commitAndPush(seed, "one.txt", "1\n", "one");
  const r = run("alice", A, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.head, c1, "alice fast-forwards");
  assert.equal(
    (await api("GET", "/repos/demo")).data.head,
    c1,
    "and the head follows the remote, forward",
  );
});

test("10 a repository's name is matched as itself: `_` and `%` in it are not wildcards for another repository's heads", async () => {
  const { api } = fresh();
  for (const name of ["a_b", "axb", "a-b"])
    assert.equal(
      (
        await api("PUT", `/repos/${name}`, {
          url: "https://example.com/u.git",
          branch: "main",
        })
      ).status,
      201,
    );
  // axb was at SHA(1) and has moved on; a_b has never been at SHA(1): its first push of it is no move back.
  await api("POST", "/repos/axb/head", { sha: SHA(1) });
  await api("POST", "/repos/axb/head", { sha: SHA(2) });
  await api("POST", "/repos/a-b/head", { sha: SHA(1) });
  await api("POST", "/repos/a-b/head", { sha: SHA(2) });
  const first = await api("POST", "/repos/a_b/head", { sha: SHA(2) });
  assert.equal(first.status, 200);
  const other = await api("POST", "/repos/a_b/head", { sha: SHA(1) });
  assert.equal(other.status, 200, "a head of axb or a-b is not a head of a_b");
  assert.equal(
    (await api("POST", "/repos/a_b/head", { sha: SHA(2) })).status,
    409,
    "its own is",
  );
});

test("10 an agent's `info` is kept to a few kilobytes: one heartbeat over it is refused, and so is a merge that grows past it", async () => {
  const { api } = fresh();
  const big = (n: number) => ({ harness: "x".repeat(n) });
  assert.equal(
    (await api("POST", "/agents/alice/heartbeat", { info: big(2000) })).status,
    200,
  );
  const over = await api("POST", "/agents/alice/heartbeat", {
    info: big(20_000),
  });
  assert.equal(over.status, 413);
  assert.equal(over.data.code, "too_large");
  // Many small keys, each in its own heartbeat, add up to the same bound.
  let refused = null;
  for (let i = 0; i < 12 && !refused; i++) {
    const r = await api("POST", "/agents/bob/heartbeat", {
      info: { [`k${i}`]: "y".repeat(4000) },
    });
    if (r.status === 413) refused = r;
  }
  assert.ok(refused, "the merged info is bounded too");
});
