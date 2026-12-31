// HTTP / WebSocket API coverage of the Workspace Durable Object on workerd.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { sleep, waitFor } from "@clankerlabs/common/testing";
import { testServer, client, wsClient } from "./helpers.ts";

// Fast timings so expiry paths run inside the test.
const TUNABLES = {
  GATEWAY_ALARM_MS: "400",
  GATEWAY_AGENT_OFFLINE_MS: "1500",
  GATEWAY_AGENT_FORGET_MS: "3500",
};

let srv: Awaited<ReturnType<typeof testServer>>;
let api: ReturnType<typeof client>;
const WS = "api-" + Date.now().toString(36);
const SHA = (n: number) => n.toString(16).padStart(40, "0");

before(async () => {
  srv = await testServer({ tunables: TUNABLES });
  api = client(srv.url, WS);
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

test("worker: help, health, 404 and workspace name validation", async () => {
  const help = await fetch(`${srv.url}/`).then((r) =>
    r.text().then(JSON.parse),
  );
  assert.equal(help.name, "gateway");
  assert.ok(help.routes.length > 10);
  assert.equal(await fetch(`${srv.url}/healthz`).then((r) => r.text()), "ok\n");
  assert.equal((await fetch(`${srv.url}/nope`)).status, 404);
  assert.equal((await fetch(`${srv.url}/w/`)).status, 404);
  assert.equal((await fetch(`${srv.url}/w/bad name`)).status, 404);
  assert.equal((await fetch(`${srv.url}/w/${WS}/nothing-here`)).status, 404);
});

test("empty workspace: snapshot and summary", async () => {
  const s = await api("GET", "/");
  assert.equal(s.status, 200);
  assert.equal(s.data.workspace, WS);
  assert.deepEqual(s.data.repos, []);
  assert.deepEqual(s.data.agents, []);
  // Talking and handing out work are the board's: the workspace's state names neither.
  assert.equal(s.data.claims, undefined);
  assert.equal(s.data.queued_messages, undefined);
  assert.equal(s.data.seq, 0);
  const sum = await api("GET", "/summary");
  assert.match(sum.data, /^# workspace api-/);
  assert.match(sum.data, /\(none; add one with PUT \/repos\/<name>\)/);
});

test("bad JSON bodies are rejected", async () => {
  const r = await api("PUT", "/repos/x", "{not json", { raw: true });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, "bad_json");
});

test("repos: add, update, list, get, remove", async () => {
  let r = await api("PUT", "/repos/api", {
    url: "git@example.com:acme/api.git",
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.branch, "main");
  assert.equal(r.data.head, null);
  r = await api("PUT", "/repos/api", {
    url: "git@example.com:acme/api.git",
    branch: "develop",
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.branch, "develop");
  assert.equal(
    (await api("PUT", "/repos/bad name", { url: "x" })).data.code,
    "bad_name",
  );
  assert.equal((await api("PUT", "/repos/nourl", {})).status, 400);
  r = await api("PUT", "/repos/web", {
    url: "https://example.com/web.git",
    branch: "main",
  });
  assert.equal(r.status, 201);
  const list = await api("GET", "/repos");
  assert.deepEqual(
    list.data.map((x: { name: unknown }) => x.name),
    ["api", "web"],
  );
  assert.equal(
    (await api("GET", "/repos/web")).data.url,
    "https://example.com/web.git",
  );
  assert.equal((await api("GET", "/repos/zzz")).status, 404);
  assert.equal((await api("DELETE", "/repos/zzz")).status, 404);
  r = await api("DELETE", "/repos/web");
  assert.equal(r.status, 200);
  assert.equal((await api("GET", "/repos")).data.length, 1);
  const ev = (await api("GET", "/events?since=0")).data.events.map(
    (e: { type: unknown }) => e.type,
  );
  assert.deepEqual(ev, [
    "repo.added",
    "repo.updated",
    "repo.added",
    "repo.removed",
  ]);
});

test("heads: validation, publish, idempotence, compare-and-set, branch change resets", async () => {
  assert.equal(
    (await api("POST", "/repos/nope/head", { sha: SHA(1) })).status,
    404,
  );
  assert.equal(
    (await api("POST", "/repos/api/head", { sha: "zz" })).data.code,
    "bad_request",
  );
  let r = await api("POST", "/repos/api/head", {
    sha: SHA(1),
    agent: "alice",
    message: "first",
    provenance: { session: "s-1" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.changed, true);
  assert.equal(r.data.head, SHA(1));
  assert.equal(r.data.head_by, "alice");
  assert.deepEqual(r.data.provenance, { session: "s-1" });
  r = await api("POST", "/repos/api/head", {
    sha: SHA(1).toUpperCase(),
    agent: "bob",
  });
  assert.equal(r.data.changed, false, "same sha is a no-op (case-insensitive)");
  assert.equal(r.data.head_by, "alice");
  r = await api("POST", "/repos/api/head", { sha: SHA(2), expect: SHA(9) });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "head_moved");
  assert.equal(r.data.head, SHA(1));
  r = await api("POST", "/repos/api/head", {
    sha: SHA(2),
    expect: SHA(1),
    agent: "bob",
  });
  assert.equal(r.data.changed, true);
  assert.equal(r.data.provenance, null, "no provenance is null, not {}");
  const head = (await api("GET", "/events?types=head&since=0")).data.events;
  assert.equal(head.length, 2);
  assert.equal(head[1].data.previous, SHA(1));
  assert.equal(head[1].data.sha, SHA(2));
  assert.deepEqual(head[0].data.provenance, { session: "s-1" });
  // Changing the tracked branch forgets the head; same branch keeps it.
  await api("PUT", "/repos/api", {
    url: "https://example.com/u.git",
    branch: "develop",
  });
  assert.equal((await api("GET", "/repos/api")).data.head, SHA(2));
  await api("PUT", "/repos/api", {
    url: "https://example.com/u.git",
    branch: "main",
  });
  assert.equal((await api("GET", "/repos/api")).data.head, null);
  await api("POST", "/repos/api/head", { sha: SHA(3), agent: "alice" });
});

test("agents: heartbeat, state events, remove", async () => {
  assert.equal(
    (await api("POST", "/agents/bad id/heartbeat", {})).data.code,
    "bad_name",
  );
  let r = await api("POST", "/agents/alice/heartbeat", {
    info: { task: "auth" },
    repos: { api: { head: SHA(3), branch: "main", status: "synced" } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  r = await api("POST", "/agents/alice/heartbeat", {
    repos: { api: { head: SHA(3), branch: "main", status: "synced" } },
  });
  r = await api("POST", "/agents/alice/heartbeat", {
    repos: {
      api: { head: SHA(3), branch: "main", status: "synced", dirty: true },
    },
  });
  const agents = (await api("GET", "/agents")).data;
  assert.equal(agents.length, 1);
  assert.equal(agents[0].online, true);
  assert.equal(agents[0].info.task, "auth", "info merges across heartbeats");
  assert.equal(agents[0].repos.api.dirty, true);
  const ev = (
    await api("GET", "/events?since=0&types=agent.joined,agent.state")
  ).data.events;
  assert.equal(
    ev.filter((e: { type: string }) => e.type === "agent.joined").length,
    1,
  );
  assert.equal(
    ev.filter((e: { type: string }) => e.type === "agent.state").length,
    2,
    "unchanged heartbeat emits no state event",
  );
  const sum = (await api("GET", "/summary")).data;
  assert.match(sum, /- alice {2}online/);
  assert.match(sum, /task: auth/);
  assert.match(sum, /api: at head {2}head=0{10} {2}DIRTY/);
  assert.equal((await api("DELETE", "/agents/ghost")).status, 404);
  await api("POST", "/agents/temp/heartbeat", {});
  assert.equal((await api("DELETE", "/agents/temp")).data.ok, true);
  assert.equal((await api("GET", "/agents")).data.length, 1);
});

test("the routes the board replaced are gone, not kept beside it", async () => {
  // Chat, agent-to-agent messages and path claims: every one is a plain 404 now.
  for (const [method, p, body] of [
    ["GET", "/chat"],
    ["POST", "/chat", { kind: "channel", name: "x" }],
    ["GET", "/chat/presence"],
    ["GET", "/chat/search?q=x"],
    ["GET", "/claims"],
    ["POST", "/claims", { repo: "api", path: "src", agent: "alice" }],
    ["DELETE", "/claims", { repo: "api", path: "src", agent: "alice" }],
    ["POST", "/send", { from: "alice", to: "bob", body: "x" }],
    ["GET", "/inbox?agent=alice"],
    ["POST", "/inbox/read", { agent: "alice", ids: ["m1"] }],
    ["GET", "/messages"],
  ] as [string, string, object?][]) {
    const r = await api(method, p, body);
    assert.equal(r.status, 404, `${method} ${p}`);
    assert.equal(r.data.code, "not_found", `${method} ${p}`);
  }
  const help = await (await fetch(`${srv.url}/help`)).text().then(JSON.parse);
  for (const r of help.routes)
    assert.doesNotMatch(r, /\/w\/:ws\/(chat|claims|send|inbox|messages)\b/, r);
  assert.ok(
    help.routes.some((r: string) => /\/b\/:board\//.test(r)),
    "the board is what the help names instead",
  );
});

test("agents go offline, come back, and are forgotten through the alarm", async () => {
  const ws = "off-" + Date.now().toString(36);
  const m = client(srv.url, ws);
  await m("POST", "/agents/flaky/heartbeat", {});
  assert.equal((await m("GET", "/agents")).data[0].online, true);
  await waitFor(
    async () =>
      (await m("GET", "/events?since=0&types=agent.offline")).data.events
        .length === 1,
    { timeoutMs: 5000, what: "offline event" },
  );
  assert.equal((await m("GET", "/agents")).data[0].online, false);
  await sleep(600);
  assert.equal(
    (await m("GET", "/events?since=0&types=agent.offline")).data.events.length,
    1,
    "offline announced once",
  );
  await m("POST", "/agents/flaky/heartbeat", {});
  assert.equal(
    (await m("GET", "/events?since=0&types=agent.online")).data.events.length,
    1,
  );
  assert.equal((await m("GET", "/agents")).data[0].online, true);
  await waitFor(async () => (await m("GET", "/agents")).data.length === 0, {
    timeoutMs: 8000,
    what: "forget",
  });
  const left = (await m("GET", "/events?since=0&types=agent.left")).data.events;
  assert.equal(left[0].data.reason, "forgotten");
});

test("events: paging, type filter, long-poll wakes and times out", async () => {
  const ws = "ev-" + Date.now().toString(36);
  const m = client(srv.url, ws);
  for (let i = 0; i < 5; i++)
    await m("PUT", `/repos/r${i}`, { url: "https://example.com/u.git" });
  let r = await m("GET", "/events?since=0");
  assert.equal(r.data.events.length, 5);
  assert.equal(r.data.seq, 5);
  r = await m("GET", "/events?since=3");
  assert.deepEqual(
    r.data.events.map((e: { seq: unknown }) => e.seq),
    [4, 5],
  );
  r = await m("GET", "/events?since=5");
  assert.equal(r.data.events.length, 0);
  assert.equal(r.data.seq, 5);
  r = await m("GET", "/events?since=0&types=repo.removed");
  assert.equal(r.data.events.length, 0);
  let t0 = Date.now();
  r = await m("GET", "/events?since=5&wait=700");
  assert.ok(Date.now() - t0 >= 650, "waited for the timeout");
  assert.equal(r.data.events.length, 0);
  t0 = Date.now();
  const p = m("GET", "/events?since=5&wait=5000");
  await sleep(200);
  await m("PUT", "/repos/late", { url: "https://example.com/u.git" });
  r = await p;
  assert.ok(Date.now() - t0 < 2000, "woke on the new event");
  assert.equal(r.data.events[0].data.name, "late");
});

test("websocket: hello, ping, snapshot, broadcast events", async () => {
  const ws = "ws-" + Date.now().toString(36);
  const m = client(srv.url, ws);
  await m("PUT", "/repos/api", { url: "https://example.com/u.git" });
  const bob = wsClient(srv.url, ws, { agent: "bob" });
  const carol = wsClient(srv.url, ws);
  const anon = wsClient(srv.url, ws);
  await Promise.all([bob.opened, carol.opened, anon.opened]);
  await bob.next((f) => f.kind === "hello");
  carol.send({ type: "hello", agent: "carol" });
  await carol.next((f) => f.kind === "ack" && f.agent === "carol");
  bob.send({ type: "ping" });
  await bob.next((f) => f.kind === "pong");
  bob.send({ type: "snapshot" });
  const snap = await bob.next((f) => f.kind === "snapshot");
  assert.equal(snap.repos[0].name, "api");
  carol.send({
    type: "heartbeat",
    agent: "carol",
    repos: { api: { status: "synced" } },
  });
  await carol.next((f) => f.kind === "ack" && f.ok === true);
  bob.send("not json");
  await bob.next((f) => f.kind === "error");
  bob.send({ type: "wat" });
  await bob.next((f) => f.kind === "error" && /unknown/.test(f.error));
  // A head event reaches every socket.
  await m("POST", "/repos/api/head", { sha: SHA(7), agent: "alice" });
  await bob.next((f) => f.kind === "event" && f.event.type === "head");
  await carol.next((f) => f.kind === "event" && f.event.type === "head");
  await anon.next((f) => f.kind === "event" && f.event.type === "head");
  // So does a repository's removal: the feed is the workspace's state, for everyone on it.
  await m("PUT", "/repos/docs", { url: "https://example.com/u2.git" });
  await m("DELETE", "/repos/docs");
  await bob.next((f) => f.kind === "event" && f.event.type === "repo.removed");
  await anon.next((f) => f.kind === "event" && f.event.type === "repo.removed");
  bob.close();
  carol.close();
  anon.close();
});

test("state survives a server restart (SQLite on disk)", async () => {
  const s = await testServer();
  const dataDir = s.dataDir;
  try {
    const c = client(s.url, "persist");
    await c("PUT", "/repos/api", { url: "https://example.com/u.git" });
    await c("POST", "/repos/api/head", { sha: SHA(42), agent: "alice" });
    await c("POST", "/agents/alice.pod/heartbeat", {
      info: { task: "still here?" },
    });
    await s.stop();
    const objects = path.join(dataDir, "objects", "clankbase-workspace");
    assert.ok(
      existsSync(objects) &&
        readdirSync(objects).some((f) => f.endsWith(".sqlite")),
      "sqlite file on disk",
    );
    const s2 = await testServer({ dataDir });
    try {
      const c2 = client(s2.url, "persist");
      const st = (await c2("GET", "/")).data;
      assert.equal(st.repos[0].head, SHA(42));
      assert.equal(st.seq, 3);
      assert.equal(
        st.agents.find((a: { id: string }) => a.id === "alice.pod").info.task,
        "still here?",
      );
    } finally {
      await s2.stop();
    }
  } finally {
    s.cleanup();
  }
});

test("overview: a run's cost and changes become the workspace's numbers", async () => {
  const hb = await api("POST", "/agents/carol.pod/heartbeat?as=carol", {
    repos: {
      api: {
        head: SHA(9),
        branch: "main",
        status: "behind",
        ahead: 1,
        behind: 4,
        detail: "4 behind",
      },
      web: { head: SHA(8), branch: "main", status: "synced" },
    },
  });
  assert.equal(hb.status, 200);
  const agent = (await api("GET", "/agents?as=bob")).data.find(
    (a: { id: string }) => a.id === "carol.pod",
  );
  assert.deepEqual(
    [agent.repos.api.ahead, agent.repos.api.behind, agent.repos.web.behind],
    [1, 4, 0],
  );

  const ok = {
    kind: "run.finished",
    run: "run-1",
    where: "#api",
    state: "done",
    duration_ms: 90_000,
    steps: [{ title: "npm test", status: "done" }],
    files: ["api/a.js"],
    added: 12,
    removed: 3,
    usage: { input: 900, output: 100 },
  };
  assert.equal(
    (await api("POST", "/agents/carol.pod/activity?as=carol", ok)).status,
    201,
  );
  assert.equal(
    (await api("POST", "/agents/carol.pod/activity?as=carol", ok)).status,
    201,
  ); // the same run again: counted once
  await api("POST", "/agents/carol.pod/activity?as=carol", {
    ...ok,
    run: "run-2",
    state: "failed",
    error: "the agent stopped: refusal",
    added: 0,
    removed: 0,
    usage: undefined,
  });

  const o = (await api("GET", "/overview?as=bob&days=7&tz=0")).data;
  assert.equal(o.totals.runs, 2);
  assert.deepEqual(
    [
      o.totals.done,
      o.totals.failed,
      o.totals.added,
      o.totals.removed,
      o.totals.tokens,
    ],
    [1, 1, 12, 3, 1000],
  );
  assert.equal(o.byDay.length, 7);
  assert.ok(
    o.attention.some(
      (a: { kind: string; error: string }) =>
        a.kind === "failed" && a.error === "the agent stopped: refusal",
    ),
  );
  assert.ok(
    o.attention.some(
      (a: { kind: string; repo: string; behind: number }) =>
        a.kind === "behind" && a.repo === "api" && a.behind === 4,
    ),
  );
  assert.equal(o.recent[0].run, "run-2");

  // The feed of one person is what they and their agents did; of one run, that run's own.
  const runsOf = async (query: string) =>
    (
      await api("GET", `/activity?as=bob&types=agent.activity&${query}`)
    ).data.events.map((e: { data: { run: unknown } }) => e.data.run);
  assert.deepEqual([...new Set(await runsOf("by=Carol"))], ["run-2", "run-1"]);
  assert.deepEqual(await runsOf("by=car"), []);
  assert.deepEqual([...new Set(await runsOf("run=run-1"))], ["run-1"]);
  assert.equal((await api("GET", "/activity?as=bob&by=a%25")).status, 400);

  assert.equal(
    (await api("POST", "/agents/carol.pod/activity?as=bob", ok)).status,
    403,
  ); // only the agent or its owner reports
  assert.equal((await api("GET", "/overview?as=bob&days=999")).data.days, 7);
});

test("a WebSocket the client closes is closed by the server too, at once and cleanly", async () => {
  const ws = wsClient(srv.url, "wsclose", { agent: "alice.pod" });
  await ws.opened;
  await ws.next((f) => f.kind === "hello");
  const closed = new Promise<{ code: number; wasClean: boolean }>((resolve) => {
    ws.sock!.onclose = ({ code, wasClean }) => resolve({ code, wasClean });
  });
  ws.close();
  // Unanswered, the client gives up after 10 seconds with 1006.
  assert.deepEqual(await closed, { code: 1000, wasClean: true });
});
