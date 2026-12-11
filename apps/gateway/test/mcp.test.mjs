// `coordinator mcp` end to end: the CLI's MCP server over stdio, driven the
// way a harness drives it, against workerd and a real git remote, with two
// agents so heads, board posts and events cross between them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { testServer, client, waitFor, git, makeRemote, commitAndPush, tmp, sleep } from "./helpers.mjs";
import { mcpClient as startMcp, LATEST } from "./mcp-harness.mjs";

const WS = "mcp-" + Date.now().toString(36);
let srv;
let api;
let dir;
let origin;
let seed;
let c0;
let alice;
let bob;

const mcpClient = (agent, root, env = {}) => startMcp({ server: srv.url, workspace: WS, agent, root, env });

before(async () => {
  srv = await testServer();
  api = client(srv.url, WS);
  dir = tmp("cb-mcp-");
  ({ origin, seed, c0 } = makeRemote(dir));
  alice = mcpClient("alice.mcp", path.join(dir, "A"));
  bob = mcpClient("bob.mcp", path.join(dir, "B"));
});
after(async () => {
  for (const c of [alice, bob]) if (c && c.child.exitCode === null) c.child.kill();
  await srv?.stop();
  srv?.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

test("initialize: protocol version negotiation, capabilities, instructions", async () => {
  const r = await alice.init("2025-06-18");
  assert.equal(r.result.protocolVersion, "2025-06-18", "a claimed older revision is echoed");
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.result.serverInfo.name, "gateway");
  assert.match(r.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
  assert.match(r.result.instructions, /Call status first/);
  // The revisions the server does not follow are not claimed: `2025-03-26` requires batches, which it refuses.
  for (const notClaimed of ["2025-03-26", "2024-11-05", "1999-01-01", "2026-07-28"]) {
    const other = await alice.request("initialize", { protocolVersion: notClaimed });
    assert.equal(other.result.protocolVersion, LATEST, `${notClaimed} gets the newest claimed revision`);
  }
  assert.equal(LATEST, "2025-11-25");
  assert.equal((await alice.init()).result.protocolVersion, LATEST, "the newest claimed revision is echoed");
  await bob.init();
});

test("tools/list: the board's tools first, then reviews, then the pod's workspace tools, each with an object schema", async () => {
  const r = await alice.request("tools/list", {});
  const names = r.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    ...["board_channels", "board_read", "board_thread", "board_post", "board_reply", "board_tasks", "board_task_create", "board_task_claim", "board_task_complete", "board_task_release"],
    ...["review_open", "review_revise"],
    ...["status", "sync", "publish", "repo_add", "repo_remove", "peers", "events"],
  ]);
  for (const t of r.result.tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.ok(t.description.length > 20, t.name);
    assert.ok(t.title.length > 5 && t.title.length < 40, `${t.name} has a short title`);
    // Every hint is written out: a missing one reads as the risky default.
    assert.deepEqual(Object.keys(t.annotations).sort(), ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"], t.name);
    for (const v of Object.values(t.annotations)) assert.equal(typeof v, "boolean", t.name);
  }
  const where = (f) => r.result.tools.filter((t) => f(t.annotations)).map((t) => t.name);
  // Reading the workspace and the board is marked read-only, and nothing else is.
  assert.deepEqual(
    where((a) => a.readOnlyHint),
    ["board_channels", "board_read", "board_thread", "board_tasks", "status", "peers", "events"],
  );
  // What can take something away for everyone: removing a repository, and changing its tracked branch.
  assert.deepEqual(
    where((a) => !a.readOnlyHint && a.destructiveHint),
    ["repo_add", "repo_remove"],
  );
  assert.deepEqual(
    where((a) => !a.readOnlyHint && a.idempotentHint),
    ["sync", "publish", "repo_add", "repo_remove"],
  );
  // The results a later call needs fields from say so.
  assert.deepEqual(
    r.result.tools.filter((t) => t.outputSchema).map((t) => t.name),
    ["board_read", "board_post", "board_reply", "board_task_create", "board_task_claim", "review_open", "review_revise", "events"],
  );
  // No schema has a combinator at its top level: several model APIs refuse a tool that has one.
  for (const t of r.result.tools) for (const k of ["anyOf", "oneOf", "allOf", "not"]) assert.equal(k in t.inputSchema, false, `${t.name} ${k}`);
  // The list is one page: the server hands out no cursor, so any cursor is unknown.
  assert.equal(r.result.nextCursor, undefined);
  const paged = await alice.request("tools/list", { cursor: "page-2" });
  assert.equal(paged.error.code, -32602);
  assert.equal(paged.result, undefined);
});

test("protocol errors: parse, invalid request, unknown method, unknown tool; notifications get no reply", async () => {
  const before = alice.lines.length;
  alice.notify("notifications/initialized");
  const ping = await alice.request("ping", {});
  assert.deepEqual(ping.result, {});
  assert.equal(alice.lines.length, before + 1, "the notification produced no line");
  const nf = await alice.request("tools/frobnicate", {});
  assert.equal(nf.error.code, -32601);
  const ut = await alice.request("tools/call", { name: "nope", arguments: {} });
  assert.equal(ut.error.code, -32602);
  assert.match(ut.error.message, /Unknown tool: nope/);
  const inv = await alice.request(undefined, undefined, 99);
  assert.equal(inv.error.code, -32600);
  // Parameters that are not an object, and an initialize with no version, are the caller's mistake
  // (-32602), not the server's (-32603). No parameters at all, or null, is fine where none are needed.
  assert.deepEqual((await alice.request("ping", null)).result, {});
  assert.deepEqual((await alice.request("ping")).result, {});
  assert.equal((await alice.request("tools/list", null)).result.tools.length, 19);
  for (const [method, params] of [
    ["tools/call", null],
    ["tools/call", { arguments: {} }],
    ["tools/call", { name: 7 }],
    ["tools/call", [1]],
    ["tools/list", "all"],
    ["initialize", null],
    ["initialize", {}],
    ["initialize", { protocolVersion: 20251125 }],
  ]) {
    const bad = await alice.request(method, params);
    assert.equal(bad.error?.code, -32602, `${method} ${JSON.stringify(params)}: ${JSON.stringify(bad)}`);
  }
});

test("a request whose id cannot be read: an error with no id under 2025-11-25, never id null", async () => {
  // `2025-11-25` lets an error leave the id out. The line has no `id` key at all.
  for (const [line, code, message] of [
    ["{not json", -32700, "Parse error"],
    ["[]", -32600, "Invalid Request"],
    ['"ping"', -32600, "Invalid Request"],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', -32600, "Invalid Request"],
    ['{"jsonrpc":"2.0","id":1.5,"method":"ping"}', -32600, "Invalid Request"],
    ['{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}', -32600, "Invalid Request"],
    ['{"jsonrpc":"1.0","method":"ping"}', -32600, "Invalid Request"],
  ]) {
    const n = alice.lines.length;
    alice.raw(line);
    await waitFor(() => alice.lines.length > n, { what: `an answer to ${line}` });
    assert.equal(alice.lines.at(-1), JSON.stringify({ jsonrpc: "2.0", error: { code, message } }), line);
  }
  // A client's own answer (this server asks nothing) is dropped without a word.
  const n = alice.lines.length;
  alice.raw('{"jsonrpc":"2.0","id":4,"result":{}}');
  alice.raw('{"jsonrpc":"2.0","id":5,"error":{"code":-32601,"message":"no"}}');
  assert.deepEqual((await alice.request("ping", {})).result, {});
  assert.equal(alice.lines.length, n + 1);
  assert.ok(alice.lines.every((l) => !/"id":null/.test(l)), "no line carries id null");

  // `2025-06-18` has no valid line for it (an error there needs a string or number id), so nothing is
  // written to the protocol and the reason goes to the log. The same holds before any initialize.
  const old = mcpClient("erin.mcp", path.join(dir, "E"));
  old.raw("{not json");
  assert.deepEqual((await old.request("ping", {})).result, {});
  await old.init("2025-06-18");
  old.raw("{still not json");
  old.raw("[]");
  old.raw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
  assert.deepEqual((await old.request("ping", {})).result, {});
  assert.equal(old.lines.length, 3, "the two pings and the initialize, and nothing for the unreadable lines");
  assert.match(old.stderr, /Parse error: not answered/);
  assert.match(old.stderr, /Invalid Request: not answered/);
  assert.equal(await old.close(), 0);
});

test("argument checking: required, unknown, types and enums come back as tool errors", async () => {
  let r = await alice.call("repo_add", { name: "x" });
  assert.equal(r.isError, true);
  assert.match(r.text, /missing required argument: url/);
  r = await alice.call("status", { verbose: true });
  assert.match(r.text, /unknown argument: verbose/);
  r = await alice.call("events", { since: "now" });
  assert.match(r.text, /since must be a integer/);
  r = await alice.call("status", { format: "yaml" });
  assert.match(r.text, /format must be one of text, json/);
  r = await alice.call("publish", { repos: [1] });
  assert.match(r.text, /repos must be an array of strings/);
  // The bounds a schema declares are held, not left to the server behind the tool.
  r = await alice.call("events", { wait_ms: 99999 });
  assert.equal(r.isError, true);
  assert.match(r.text, /wait_ms must be at most 25000/);
  r = await alice.call("events", { since: -1 });
  assert.match(r.text, /since must be at least 0/);
  r = await alice.call("board_read", { channel: "dev", limit: 0 });
  assert.match(r.text, /limit must be at least 1/);
  r = await alice.call("board_read", { channel: "dev", limit: 201 });
  assert.match(r.text, /limit must be at most 200/);
  // A claim names a task or a channel; with neither nothing is sent to the board.
  r = await alice.call("board_task_claim", {});
  assert.equal(r.isError, true);
  assert.match(r.text, /give id or channel/);
  r = await alice.call("board_task_claim", { lease: 900 });
  assert.match(r.text, /give id or channel/);
  // A refused call carries no structured content.
  assert.equal(r.structured, undefined);
  // The tools the board replaced are gone, not renamed.
  for (const gone of ["claim", "release", "send", "inbox", "mark_read", "messages"]) {
    const g = await alice.request("tools/call", { name: gone, arguments: {} });
    assert.equal(g.error.code, -32602, gone);
  }
});

test("presence: an MCP session heartbeats and shows online", async () => {
  await waitFor(async () => {
    const agents = (await api("GET", "/agents")).data;
    return agents.some((a) => a.id === "alice.mcp" && a.online && a.info.client === "gateway-mcp") && agents.some((a) => a.id === "bob.mcp");
  }, { what: "both MCP sessions online" });
});

test("repo_add, status (text and json), sync clones and publishes", async () => {
  let r = await alice.call("repo_add", { name: "demo", url: origin });
  assert.equal(r.isError, false);
  assert.equal(r.json.name, "demo");
  assert.equal(r.json.branch, "main");
  r = await alice.call("status");
  assert.match(r.text, /- demo {2}.*branch=main {2}head=-/);
  r = await alice.call("sync");
  assert.equal(r.json.demo.status, "synced");
  assert.equal(r.json.demo.head, c0);
  assert.ok(existsSync(path.join(dir, "A", "demo", ".git")));
  r = await alice.call("status", { format: "json" });
  assert.equal(r.json.repos[0].head, c0);
  assert.equal(r.json.repos[0].head_by, "alice.mcp");
  r = await bob.call("sync");
  assert.equal(r.json.demo.status, "synced");
});

test("publish after a push; the other agent's sync fast-forwards", async () => {
  const c1 = commitAndPush(path.join(dir, "A", "demo"), "a.txt", "alice\n", "alice adds a.txt");
  let r = await alice.call("publish", { repos: ["demo"] });
  // A structured result is an object, so the list is under `published`; the text is the same JSON.
  assert.deepEqual(r.json, { published: [{ repo: "demo", head: c1, changed: true, provenance: null }] });
  assert.deepEqual(r.structured, r.json);
  r = await bob.call("sync");
  assert.equal(r.json.demo.status, "synced");
  assert.equal(git(path.join(dir, "B", "demo"), "rev-parse", "HEAD"), c1);
  // A push from outside any agent is picked up by the next sync and published.
  git(seed, "pull", "-q", "--ff-only", "origin", "main");
  const c2 = commitAndPush(seed, "s.txt", "seed\n", "seed pushes");
  r = await bob.call("sync");
  assert.equal(r.json.demo.head, c2);
  assert.equal((await api("GET", "/repos/demo")).data.head, c2);
  r = await alice.call("publish", { repos: ["nope"] });
  assert.equal(r.isError, true);
  assert.match(r.text, /no such repo in workspace: nope/);
});

test("events: paging and a long-poll that wakes on another agent's write", async () => {
  let r = await alice.call("events", { since: 0, types: ["head"] });
  assert.ok(r.json.events.length >= 3);
  assert.ok(r.json.events.every((e) => e.type === "head"));
  assert.deepEqual(r.structured, r.json, "the structured result and the text say the same");
  // A text result (the summary) has no structured content; peers is a list under `peers`.
  assert.equal((await alice.call("status")).structured, undefined);
  r = await alice.call("peers");
  const others = r.structured.peers.map((p) => p.agent);
  assert.ok(others.includes("bob.mcp") && !others.includes("alice.mcp"), `the others, not the caller: ${others}`);
  const seq = (await alice.call("events", { since: 0 })).json.seq;
  const t0 = Date.now();
  const waiting = alice.call("events", { since: seq, wait_ms: 10000 });
  await sleep(300);
  // Requests run concurrently: other calls are answered while one waits.
  const ping = await alice.request("ping", {});
  assert.deepEqual(ping.result, {});
  await bob.call("repo_add", { name: "second", url: "https://example.invalid/second.git" });
  r = await waiting;
  assert.ok(Date.now() - t0 < 5000, "woke on the new event");
  assert.equal(r.json.events[0].type, "repo.added");
  assert.equal(r.json.events[0].data.name, "second");
  assert.equal((await bob.call("repo_remove", { name: "second" })).json.ok, true);
});

test("a cancelled call stops and sends nothing more; the server goes on", async () => {
  const seq = (await alice.call("events", { since: 0 })).json.seq;
  const id = alice.nextId;
  const t0 = Date.now();
  let answered = false;
  alice.request("tools/call", { name: "events", arguments: { since: seq, wait_ms: 10000 } }).then(() => (answered = true));
  await sleep(300);
  const before = alice.lines.length;
  alice.notify("notifications/cancelled", { requestId: id, reason: "the user\u001b[2J moved on" });
  // The wait at the server was dropped, not sat out: the next event would have answered it.
  await waitFor(() => /request \d+ cancelled: the user \[2J moved on/.test(alice.stderr), { what: "the cancellation in the log" });
  await bob.call("repo_add", { name: "third", url: "https://example.invalid/third.git" });
  assert.deepEqual((await alice.request("ping", {})).result, {});
  await sleep(400);
  assert.equal(answered, false, "no answer to a cancelled request");
  assert.equal(alice.lines.length, before + 1, "only the ping was answered");
  assert.ok(alice.lines.slice(before).every((l) => JSON.parse(l).id !== id));
  assert.ok(Date.now() - t0 < 5000);
  // What cannot be cancelled, or names nothing running, changes nothing: an unknown id, an answered
  // one, a malformed notice.
  alice.notify("notifications/cancelled", { requestId: 987654 });
  alice.notify("notifications/cancelled", { requestId: id });
  alice.notify("notifications/cancelled", {});
  alice.notify("notifications/cancelled");
  assert.deepEqual((await alice.request("ping", {})).result, {});
  assert.equal((await bob.call("repo_remove", { name: "third" })).json.ok, true);

  // With a cancelled call in flight, closing stdin ends the server at once: it does not sit the wait out.
  const dana = mcpClient("dana.mcp", path.join(dir, "D"));
  await dana.init();
  const at = (await dana.call("events", { since: 0 })).json.seq;
  const waiting = dana.nextId;
  dana.request("tools/call", { name: "events", arguments: { since: at, wait_ms: 20000 } });
  await sleep(300);
  dana.notify("notifications/cancelled", { requestId: waiting });
  const closed = Date.now();
  assert.equal(await dana.close(), 0);
  assert.ok(Date.now() - closed < 5000, "the cancelled wait did not hold the exit");
  assert.ok(dana.lines.every((l) => JSON.parse(l).id !== waiting));
});

test("the board's tools: a thread, a reply, and a task claimed and completed", async () => {
  // No board by the workspace's name yet: the board's own refusal comes back as a tool error.
  const none = await alice.call("board_channels");
  assert.equal(none.isError, true);
  assert.match(none.text, /no board named/);
  const made = await fetch(`${srv.url}/b`, { method: "POST", headers: { authorization: "Bearer alice", "content-type": "application/json" }, body: JSON.stringify({ name: WS }) });
  assert.equal(made.status, 201);

  const posted = (await alice.call("board_post", { channel: "dev", text: "who can look at the build?" })).json.message;
  assert.equal(posted.by.actor, "gateway:user:alice+mcp");
  const reply = (await bob.call("board_reply", { re: posted.id, text: "on it" })).json.message;
  assert.equal(reply.re, posted.id);
  const threads = (await bob.call("board_read", { channel: "dev" })).json.threads;
  assert.equal(threads.length, 1);
  const thread = (await alice.call("board_thread", { id: posted.id })).json;
  assert.deepEqual([thread.message.text, ...thread.replies.map((m) => m.text)], ["who can look at the build?", "on it"]);
  assert.deepEqual((await alice.call("board_channels")).json.channels.map((c) => c.path), ["dev"]);

  const task = (await alice.call("board_task_create", { channel: "work", text: "fix the build" })).json.task;
  assert.equal(task.task.state, "ready");
  const held = (await alice.call("board_task_claim", { id: task.id })).json;
  assert.equal(held.task.task.state, "claimed");
  // A task someone holds is not the next one's to take.
  assert.equal((await bob.call("board_task_claim", { id: task.id })).isError, true);
  const done = (await alice.call("board_task_complete", { id: task.id, epoch: held.claim.epoch, token: held.claim.token, body: "green again" })).json;
  assert.equal(done.task.task.state, "completed");
  assert.equal(done.task.task.result, "green again");
  assert.deepEqual((await bob.call("board_tasks", { channel: "work", state: "completed" })).json.tasks.map((t) => t.message.id), [task.id]);
  // What the protocol refuses is a tool error with its reason, never a crash.
  const bad = await alice.call("board_post", { channel: "dev", text: "" });
  assert.equal(bad.isError, true);
  // By channel: the oldest ready task there that is the caller's to take, and when there is none a
  // null task and no claim. The fields the next call needs come as structured content.
  const next = (await alice.call("board_task_create", { channel: "queue", text: "the next one" })).json.task;
  const notBobs = await bob.call("board_task_claim", { channel: "queue" });
  assert.equal(notBobs.isError, false);
  assert.equal(notBobs.structured.task, null);
  assert.equal(notBobs.structured.claim, undefined);
  const taken = await alice.call("board_task_claim", { channel: "queue" });
  assert.equal(taken.structured.task.id, next.id);
  assert.equal(typeof taken.structured.claim.token, "string");
  assert.equal((await alice.call("board_task_claim", { channel: "queue" })).structured.task, null);
  const back = await alice.call("board_task_release", { id: next.id, epoch: taken.structured.claim.epoch, token: taken.structured.claim.token });
  assert.equal(back.structured.task.task.state, "ready");
});

test("repo_remove, and a server that is down comes back as a tool error", async () => {
  assert.equal((await alice.call("repo_remove", { name: "demo" })).json.ok, true);
  assert.equal((await alice.call("repo_remove", { name: "demo" })).isError, true);
  const lost = mcpClient("carol.mcp", path.join(dir, "C"), { GATEWAY_SERVER: "http://127.0.0.1:1" });
  await lost.init();
  const r = await lost.call("status");
  assert.equal(r.isError, true);
  assert.match(r.text, /fetch failed/);
  assert.equal(await lost.close(), 0);
});

test("signed out or unreachable: the server still starts, and each tool call says why it did nothing", async () => {
  // A stand-in for the gateway that refuses the first two questions about who the token is, then
  // answers them: the sign-in that was down comes back.
  let asked = 0;
  const seen = [];
  const stub = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/auth/whoami") return ++asked <= 2 ? json(401, { error: "token expired" }) : json(200, { agent: "frank.mcp" });
    if (req.url.endsWith("/summary")) return res.writeHead(200, { "content-type": "text/plain" }).end("workspace: stub");
    return json(200, { ok: true });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const frank = mcpClient("frank.mcp", path.join(dir, "F"), { GATEWAY_SERVER: `http://127.0.0.1:${stub.address().port}`, GATEWAY_TOKEN: "t-frank" });
  try {
    // The protocol is answered whatever the sign-in says.
    assert.equal((await frank.init()).result.protocolVersion, LATEST);
    assert.equal((await frank.request("tools/list", {})).result.tools.length, 19);
    await waitFor(() => asked >= 1, { what: "the first question at start" });
    assert.deepEqual(seen, ["GET /auth/whoami"], "no heartbeat and no call before the identity holds");
    const refused = await frank.call("status");
    assert.equal(refused.isError, true);
    assert.match(refused.text, /token expired/);
    assert.equal(asked, 2);
    assert.ok(seen.every((l) => l === "GET /auth/whoami"));
    // The failure was not kept: the next call asks again, and now the tool runs.
    const ok = await frank.call("status");
    assert.equal(ok.isError, false);
    assert.equal(ok.text, "workspace: stub");
    assert.equal(asked, 3, "asked once more, then no more");
    await frank.call("status");
    assert.equal(asked, 3);
    await waitFor(() => seen.some((l) => /^PUT .*\/agents\/frank\.mcp/.test(l) || /heartbeat/.test(l) || /^(PUT|POST) /.test(l)), { what: "presence once the identity holds" });
  } finally {
    await frank.close();
    stub.close();
  }
  // With a token and no server at all: the same, with the network's reason.
  const lost = mcpClient("gina.mcp", path.join(dir, "G"), { GATEWAY_SERVER: "http://127.0.0.1:1", GATEWAY_TOKEN: "t-gina" });
  assert.equal((await lost.init()).result.serverInfo.name, "gateway");
  const r = await lost.call("status");
  assert.equal(r.isError, true);
  assert.match(r.text, /fetch failed/);
  assert.equal(await lost.close(), 0);
});

test("marked an agent's tool (GATEWAY_ROLE=agent, as the pod's wrapper does): the protocol is answered, and a sign-in that was down is asked again", async () => {
  let asked = 0;
  const stub = createServer((req, res) => {
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/auth/whoami") return ++asked === 2 ? json(401, { error: "token expired" }) : json(200, { agent: "hugo.mcp" });
    if (req.url.endsWith("/summary")) return res.writeHead(200, { "content-type": "text/plain" }).end("workspace: stub");
    return json(200, { ok: true });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  // The server's own question at start is answered; the client's, before its first call, is not once.
  const hugo = mcpClient("hugo.mcp", path.join(dir, "H"), { GATEWAY_SERVER: `http://127.0.0.1:${stub.address().port}`, GATEWAY_TOKEN: "t-hugo", GATEWAY_ROLE: "agent" });
  try {
    assert.equal((await hugo.init()).result.serverInfo.name, "gateway");
    assert.equal((await hugo.request("tools/list", {})).result.tools.length, 19);
    const refused = await hugo.call("status");
    assert.equal(refused.isError, true);
    assert.match(refused.text, /token expired/);
    // The failure was not kept by the client either: the next call runs the tool.
    assert.equal((await hugo.call("status")).text, "workspace: stub");
  } finally {
    await hugo.close();
    stub.close();
  }
  // No server at all: the protocol is answered here too.
  const lost = mcpClient("ivan.mcp", path.join(dir, "I"), { GATEWAY_SERVER: "http://127.0.0.1:1", GATEWAY_TOKEN: "t-ivan", GATEWAY_ROLE: "agent" });
  assert.equal((await lost.init()).result.serverInfo.name, "gateway");
  assert.match((await lost.call("status")).text, /fetch failed/);
  assert.equal(await lost.close(), 0);
});

test("names every object has are not arguments, and a request id used twice is cancelled for every call that holds it", async () => {
  // `__proto__` and the names of Object.prototype are found on a schema's properties object but are no argument.
  const args = JSON.parse('{"__proto__": 1, "constructor": 2, "toString": 3}');
  for (const name of ["__proto__", "constructor", "toString"]) {
    const r = await alice.call("status", { [name]: 1 });
    assert.equal(r.isError, true, name);
    assert.match(r.text, new RegExp(`unknown argument: ${name}`));
  }
  assert.equal((await alice.call("status", args)).isError, true);
  // One id on two calls at once is the client's mistake; cancelling it still ends both without an answer.
  const seq = (await alice.call("events", { since: 0 })).json.seq;
  const before = alice.lines.length;
  const wait = JSON.stringify({ jsonrpc: "2.0", id: 4242, method: "tools/call", params: { name: "events", arguments: { since: seq, wait_ms: 3000 } } });
  alice.raw(wait);
  alice.raw(wait);
  await sleep(300);
  alice.notify("notifications/cancelled", { requestId: 4242 });
  await waitFor(() => /request 4242 cancelled/.test(alice.stderr), { what: "the cancellation" });
  assert.deepEqual((await alice.request("ping", {})).result, {});
  await sleep(500);
  assert.ok(alice.lines.slice(before).every((l) => JSON.parse(l).id !== 4242), "neither call was answered");
});

test("closing stdin answers in-flight requests, then exits 0", async () => {
  const seq = (await bob.call("events", { since: 0 })).json.seq;
  const waiting = bob.request("tools/call", { name: "events", arguments: { since: seq, wait_ms: 1500 } });
  await sleep(100);
  bob.child.stdin.end();
  const r = await waiting;
  assert.deepEqual(JSON.parse(r.result.content[0].text).events, []);
  assert.equal(await bob.exited, 0);
  assert.equal(await alice.close(), 0);
});
