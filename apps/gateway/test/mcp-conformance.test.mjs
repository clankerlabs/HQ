// The board's MCP server (`coordinator mcp`) against the official schema of every revision it claims.
//
// The schemas are the specification's own schema.json files, kept byte for byte under
// tests/standards/mcp/<revision>/ (its README says where each came from). For each claimed revision this
// file starts the real server the way a harness does, asks for that revision, and drives everything the
// server can say: initialize, ping, tools/list, a call of every tool against a real gateway and board,
// and each way a request is refused. EVERY line the server wrote is then checked against that
// revision's definition of a response, and each result against the definition of its own type.
//
// A revision the server claims with no schema here, or a schema here for a revision it does not claim,
// fails the first test: the claim and its evidence move together.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { PROTOCOL_VERSIONS } from "@clankerlabs/coordinator/mcp";
import { testServer, waitFor, makeRemote, commitAndPush, git, tmp, sleep } from "./helpers.mjs";
import { mcpClient } from "./mcp-harness.mjs";
import { STANDARDS, official } from "./mcp-spec.mjs";

// The tools' own schemas are JSON Schema 2020-12 (the default the specification names), read strictly:
// an unknown keyword or a malformed schema fails the compile.
const toolSchemas = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });

const RESULT_OF = { initialize: "InitializeResult", ping: "EmptyResult", "tools/list": "ListToolsResult", "tools/call": "CallToolResult" };

let srv;
let dir;
before(async () => {
  srv = await testServer();
  dir = tmp("cb-mcp-conf-");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

test("every claimed revision has its official schema here, and no other is kept", () => {
  const kept = readdirSync(STANDARDS, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  assert.deepEqual(kept, [...PROTOCOL_VERSIONS].sort());
  assert.deepEqual(PROTOCOL_VERSIONS, ["2025-11-25", "2025-06-18"], "newest first: the first is what an unknown revision is answered with");
});

test("the check bites: lines the specification forbids fail it under every claimed revision", () => {
  for (const revision of PROTOCOL_VERSIONS) {
    const spec = official(revision);
    const error = { code: -32700, message: "Parse error" };
    assert.ok(spec.line({ jsonrpc: "2.0", id: null, error }), `${revision}: id null`);
    assert.ok(spec.line({ jsonrpc: "2.0", id: 1.5, result: {} }), `${revision}: a fractional id`);
    assert.ok(spec.line({ jsonrpc: "2.0", id: 1 }), `${revision}: neither result nor error`);
    assert.ok(spec.line({ jsonrpc: "2.0", id: 1, error: { message: "no code" } }), `${revision}: an error without a code`);
    assert.ok(spec.line({ id: 1, result: {} }), `${revision}: no jsonrpc`);
    assert.equal(spec.line({ jsonrpc: "2.0", id: 1, result: {} }), null);
    assert.equal(spec.line({ jsonrpc: "2.0", id: "a", error }), null);
    // An error with no id is a valid line from `2025-11-25` on, and not before.
    assert.equal(spec.line({ jsonrpc: "2.0", error }) === null, revision >= "2025-11-25", `${revision}: an error with no id`);
    assert.ok(spec.check("CallToolResult", { isError: true }), `${revision}: a tool result needs content`);
    assert.ok(spec.check("CallToolResult", { content: [{ type: "text" }] }), `${revision}: a text block needs text`);
    assert.ok(spec.check("CallToolResult", { content: [], structuredContent: [1] }), `${revision}: structured content is an object`);
    assert.ok(spec.check("ListToolsResult", { tools: [{ name: "x" }] }), `${revision}: a tool needs an input schema`);
    assert.ok(spec.check("ListToolsResult", { tools: [{ name: "x", inputSchema: { type: "array" } }] }), `${revision}: an input schema is an object schema`);
    assert.ok(spec.check("ListToolsResult", { tools: [{ name: "x", inputSchema: { type: "object" }, annotations: { readOnlyHint: "yes" } }] }), `${revision}: a hint is a boolean`);
    assert.ok(spec.check("InitializeResult", { protocolVersion: revision, capabilities: {} }), `${revision}: initialize names the server`);
  }
});

for (const revision of PROTOCOL_VERSIONS) {
  test(`${revision}: every line the server writes is valid under the official schema`, async () => {
    const spec = official(revision);
    const ws = `conf-${revision.replaceAll("-", "")}`;
    const home = path.join(dir, revision);
    mkdirSync(home, { recursive: true });
    const { origin, c0 } = makeRemote(home);
    const started = [];
    const start = (agent, env = {}) => {
      const c = mcpClient({ server: srv.url, workspace: ws, agent, root: path.join(home, agent), env });
      started.push(c);
      return c;
    };
    // One request, its answer checked as a line and as the result type of its method.
    const ask = async (c, method, params) => {
      const r = await c.request(method, params);
      assert.equal(spec.line(r), null, `${method}: ${JSON.stringify(r)}`);
      if (r.result) assert.equal(spec.check(RESULT_OF[method] ?? "EmptyResult", r.result), null, `${method} result: ${JSON.stringify(r.result).slice(0, 400)}`);
      return r;
    };

    const mcp = start("alice.conf");
    const other = start("bob.conf");
    try {
      // Before initialize: a ping is answered, and a line that cannot be read gets no answer at all.
      mcp.raw("{not json");
      assert.deepEqual((await ask(mcp, "ping", {})).result, {});
      const init = await ask(mcp, "initialize", { protocolVersion: revision, capabilities: {}, clientInfo: { name: "conformance", version: "0" } });
      assert.equal(init.result.protocolVersion, revision);
      mcp.notify("notifications/initialized");
      await other.init(revision);

      const tools = (await ask(mcp, "tools/list", {})).result.tools;
      assert.equal(tools.length, 19);
      const inputOf = new Map();
      const outputOf = new Map();
      for (const t of tools) {
        inputOf.set(t.name, toolSchemas.compile(t.inputSchema));
        if (t.outputSchema) outputOf.set(t.name, toolSchemas.compile(t.outputSchema));
      }

      // One tool call. `ok` says how it must end. The arguments of a call that must work are valid under
      // the tool's own input schema, and what comes back is valid under its output schema.
      const ran = new Set();
      const refused = new Set();
      const call = async (c, name, args, { ok = true } = {}) => {
        const r = (await ask(c, "tools/call", { name, arguments: args })).result;
        assert.equal(!r.isError, ok, `${name} ${JSON.stringify(args)}: ${r.content[0].text.slice(0, 300)}`);
        assert.equal(r.content.length, 1);
        assert.equal(r.content[0].type, "text");
        if (!ok) {
          assert.equal(r.structuredContent, undefined, `${name}: a refused call carries no structured content`);
          refused.add(name);
          return r;
        }
        ran.add(name);
        assert.equal(inputOf.get(name)(args ?? {}), true, `${name}: the test's own arguments are valid`);
        if (r.structuredContent !== undefined) assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent, `${name}: the text is the structured content as JSON`);
        const output = outputOf.get(name);
        if (output) {
          assert.ok(r.structuredContent, `${name} declares an output schema, so its result is structured`);
          assert.equal(output(r.structuredContent), true, `${name}: ${toolSchemas.errorsText(output.errors)}`);
        }
        return r;
      };
      const made = await fetch(`${srv.url}/b`, { method: "POST", headers: { authorization: "Bearer alice", "content-type": "application/json" }, body: JSON.stringify({ name: ws }) });
      assert.equal(made.status, 201);

      // ---- every tool, working -------------------------------------------------------------------
      await call(mcp, "repo_add", { name: "demo", url: origin });
      await call(mcp, "status", {});
      await call(mcp, "status", { format: "json" });
      await call(mcp, "sync", {});
      await call(other, "sync", {});
      commitAndPush(path.join(home, "alice.conf", "demo"), "a.txt", "a\n", "adds a.txt");
      assert.equal((await call(mcp, "publish", { repos: ["demo"] })).structuredContent.published[0].changed, true);
      // A review of the pushed range c0...HEAD, then its second revision at a new pushed head.
      const opened = (await call(mcp, "review_open", { repo: "demo", base: c0, title: "adds a.txt", reviewers: ["bob"] })).structuredContent;
      assert.match(opened.id, /^rv_[0-9a-f]{16}$/);
      assert.deepEqual([opened.revision, opened.path, opened.files], [1, `/w/${ws}/reviews/${opened.id}`, 1]);
      commitAndPush(path.join(home, "alice.conf", "demo"), "b.txt", "b\n", "adds b.txt");
      assert.equal((await call(mcp, "review_revise", { id: opened.id })).structuredContent.revision, 2);
      assert.ok((await call(mcp, "peers", {})).structuredContent.peers.some((p) => p.agent === "bob.conf"));
      const log = (await call(mcp, "events", { since: 0, types: ["head"] })).structuredContent;
      assert.ok(log.events.length >= 2 && log.seq >= 2);
      const posted = (await call(mcp, "board_post", { channel: "dev", text: "who can look at the build?" })).structuredContent.message;
      await call(other, "board_reply", { re: posted.id, text: "on it" });
      await call(mcp, "board_channels", {});
      const read = (await call(mcp, "board_read", { channel: "dev", limit: 10 })).structuredContent;
      assert.equal(read.threads.length, 1);
      assert.equal((await call(mcp, "board_read", { channel: "dev", after: read.cursor })).structuredContent.threads.length, 0);
      await call(mcp, "board_thread", { id: posted.id });
      const task = (await call(mcp, "board_task_create", { channel: "work", text: "fix the build" })).structuredContent.task;
      await call(mcp, "board_tasks", { channel: "work", state: "ready" });
      const held = (await call(mcp, "board_task_claim", { id: task.id, lease: 300 })).structuredContent;
      await call(mcp, "board_task_release", { id: task.id, epoch: held.claim.epoch, token: held.claim.token });
      const again = (await call(mcp, "board_task_claim", { channel: "work" })).structuredContent;
      assert.equal(again.task.id, task.id);
      // Nothing ready: a null task and no claim, which the output schema allows.
      assert.equal((await call(mcp, "board_task_claim", { channel: "work" })).structuredContent.task, null);
      await call(mcp, "board_task_complete", { id: task.id, epoch: again.claim.epoch, token: again.claim.token, result: "green again" });
      await call(mcp, "repo_add", { name: "second", url: "https://example.invalid/second.git" });
      await call(mcp, "repo_remove", { name: "second" });
      assert.deepEqual([...ran].sort(), tools.map((t) => t.name).sort(), "every tool was called and worked");

      // ---- reading changes nothing ---------------------------------------------------------------
      // The tools marked read-only leave the workspace's log and the board exactly where they were.
      const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
      assert.deepEqual(readOnly, ["board_channels", "board_read", "board_thread", "board_tasks", "status", "peers", "events"]);
      const mark = async () => {
        const seq = (await (await fetch(`${srv.url}/w/${ws}/events?since=0`)).json()).seq;
        const board = (await (await fetch(`${srv.url}/b/${ws}/channels`, { headers: { authorization: "Bearer alice" } })).json()).cursor;
        return { seq, board };
      };
      const beforeReads = await mark();
      assert.ok(beforeReads.seq > 0 && beforeReads.board);
      const readArgs = { status: { format: "json" }, events: { since: 0 }, board_read: { channel: "dev" }, board_thread: { id: posted.id }, board_tasks: {} };
      for (const name of readOnly) await call(mcp, name, readArgs[name] ?? {});
      assert.deepEqual(await mark(), beforeReads, "a read-only tool changed something");
      // The check can see a change: one post moves the board's mark.
      await call(mcp, "board_post", { channel: "dev", text: "a write" });
      assert.notDeepEqual(await mark(), beforeReads);

      // ---- every way a call is refused -----------------------------------------------------------
      // Arguments the tool's own schema refuses come back as tool errors: the server holds the schema it
      // publishes. An unknown argument is refused by every tool.
      for (const t of tools) {
        assert.equal(inputOf.get(t.name)({ nope: 1 }), false, `${t.name}'s schema allows no unknown argument`);
        await call(mcp, t.name, { nope: 1 }, { ok: false });
      }
      assert.deepEqual([...refused].sort(), tools.map((t) => t.name).sort());
      for (const [name, args] of [
        ["repo_add", { name: "x" }],
        ["repo_add", { name: 1, url: "u" }],
        ["status", { format: "yaml" }],
        ["publish", { repos: "demo" }],
        ["publish", { repos: [1] }],
        ["events", { since: -1 }],
        ["events", { since: 1.5 }],
        ["events", { wait_ms: 25001 }],
        ["board_read", { channel: "dev", limit: 0 }],
        ["board_read", { channel: "dev", limit: 201 }],
        ["board_read", {}],
        ["board_task_claim", { id: task.id, lease: 29 }],
        ["board_task_claim", { id: task.id, lease: 3601 }],
        ["board_task_claim", { id: task.id, lease: "15m" }],
        ["board_task_complete", { id: task.id, epoch: "1", token: "t" }],
        ["review_open", { title: "no repo" }],
        ["review_open", { repo: "demo", reviewers: "bob" }],
        ["review_revise", { repo: "demo" }],
      ]) {
        assert.equal(inputOf.get(name)(args), false, `${name} ${JSON.stringify(args)} is invalid under the published schema`);
        await call(mcp, name, args, { ok: false });
      }
      // The one rule a schema here does not say (it is in the description): a claim names a task or a channel.
      await call(mcp, "board_task_claim", {}, { ok: false });
      await call(mcp, "status", "text", { ok: false }); // arguments that are not an object
      // What the gateway or the board refuses is a tool error too, with the reason.
      await call(mcp, "board_thread", { id: "999999" }, { ok: false });
      await call(mcp, "board_post", { channel: "dev", text: "" }, { ok: false });
      await call(mcp, "repo_remove", { name: "never-there" }, { ok: false });
      await call(mcp, "publish", { repos: ["never-there"] }, { ok: false });
      await call(other, "board_task_complete", { id: task.id, epoch: 99, token: "not-the-claim" }, { ok: false });
      await call(mcp, "review_revise", { id: "rv_0000000000000000" }, { ok: false });
      // The pod refuses a range that is not pushed, before anything is sent.
      const demo = path.join(home, "alice.conf", "demo");
      writeFileSync(path.join(demo, "c.txt"), "c\n");
      git(demo, "add", ".");
      git(demo, "commit", "-q", "-m", "not pushed");
      const unpushed = await call(mcp, "review_open", { repo: "demo", base: c0 }, { ok: false });
      assert.match(unpushed.content[0].text, /^HEAD \([0-9a-f]+\) is on no remote branch: push it first/);

      // Protocol errors, each with the code the specification names.
      const code = async (method, params) => (await ask(mcp, method, params)).error?.code;
      assert.equal(await code("tools/call", { name: "nope", arguments: {} }), -32602, "an unknown tool");
      assert.equal(await code("tools/call", {}), -32602, "no tool name");
      assert.equal(await code("tools/call", null), -32602);
      assert.equal(await code("tools/call", [1]), -32602, "params that are not an object");
      assert.equal(await code("tools/list", { cursor: "nope" }), -32602, "an unknown cursor");
      assert.equal(await code("initialize", {}), -32602, "no protocol version");
      assert.equal(await code("tools/frobnicate", {}), -32601, "an unknown method");
      assert.equal(await code("server/discover", {}), -32601, "a method of a newer revision");
      assert.equal(await code("resources/list", {}), -32601, "a capability the server does not declare");
      const invalid = await ask(mcp, undefined, undefined, "no method");
      assert.equal(invalid.error.code, -32600);
      // A string id is echoed as a string, a number as a number.
      assert.equal((await mcp.request("ping", {}, "a-string-id")).id, "a-string-id");

      // Requests whose id cannot be read. Under `2025-11-25` each gets an error with no id; before it
      // there is no valid line for them, so there is none.
      const unread = ["{still not json", "[]", "7", '{"jsonrpc":"2.0","id":null,"method":"ping"}', '{"jsonrpc":"2.0","id":true,"method":"ping"}', '{"jsonrpc":"2.0","id":2.5,"method":"tools/list"}'];
      const n = mcp.lines.length;
      for (const line of unread) mcp.raw(line);
      await ask(mcp, "ping", {});
      const withoutId = mcp.lines.slice(n).filter((l) => !("id" in JSON.parse(l)));
      assert.equal(withoutId.length, revision >= "2025-11-25" ? unread.length : 0);
      assert.equal(mcp.lines.length, n + 1 + withoutId.length);

      // A cancelled call: no line with its id is ever written.
      const seq = (await call(mcp, "events", { since: 0 })).structuredContent.seq;
      const cancelled = mcp.nextId;
      mcp.request("tools/call", { name: "events", arguments: { since: seq, wait_ms: 20000 } });
      await sleep(200);
      mcp.notify("notifications/cancelled", { requestId: cancelled, reason: "moved on" });
      await waitFor(() => /cancelled: moved on/.test(mcp.stderr), { what: "the cancellation" });
      await ask(mcp, "ping", {});

      // A server that cannot be reached, with a sign-in that cannot be checked: the protocol is answered
      // and a tool call says why it did nothing.
      const lost = start("carol.conf", { GATEWAY_SERVER: "http://127.0.0.1:1", GATEWAY_TOKEN: "t-unchecked" });
      assert.equal((await ask(lost, "initialize", { protocolVersion: revision, capabilities: {}, clientInfo: { name: "conformance", version: "0" } })).result.protocolVersion, revision);
      await ask(lost, "tools/list", {});
      await call(lost, "status", {}, { ok: false });
      // Under a person's name: the same, with that reason.
      const person = start("dave");
      await ask(person, "initialize", { protocolVersion: revision, capabilities: {}, clientInfo: { name: "conformance", version: "0" } });
      assert.match((await call(person, "board_post", { channel: "dev", text: "as a person" }, { ok: false })).content[0].text, /is a person, not an agent/);

      for (const c of started) assert.equal(await c.close(), 0);

      // ---- every line, as it was written ---------------------------------------------------------
      let lines = 0;
      for (const c of started) {
        for (const raw of c.lines) {
          const msg = JSON.parse(raw);
          assert.equal(spec.line(msg), null, `${revision}: ${raw.slice(0, 400)}`);
          assert.notEqual(msg.id, null, raw);
          if (c === mcp) assert.notEqual(msg.id, cancelled, "a cancelled request was answered");
          lines++;
        }
      }
      assert.ok(lines > 80, `${lines} lines checked`);
    } finally {
      for (const c of started) if (c.child.exitCode === null) c.child.kill();
    }
  });
}
