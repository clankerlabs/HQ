// The board's MCP server (`coordinator mcp`) against the official schema of every revision it claims.
//
// The schemas are the specification's own schema.json files, kept byte for byte under
// tests/standards/mcp/<revision>/ (its README says where each came from). For each claimed revision this
// file starts the real server the way a harness does, speaks that revision to it, and drives everything
// the server can say: the opening (initialize and ping, or from `2026-07-28` server/discover and a
// subscriptions/listen stream), tools/list, a call of every tool against a real gateway and board, and
// each way a request is refused. EVERY line the server wrote is then checked against that revision's
// definition of a response (or of the one notification it sends), and each result against the
// definition of its own type.
//
// A revision the server claims with no schema here, or a schema here for a revision it does not claim,
// fails the first test: the claim and its evidence move together.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { PROTOCOL_VERSIONS } from "@clankerlabs/coordinator/mcp/protocol";
import { git, sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import {
  testServer,
  makeRemote,
  commitAndPush,
  projectRoot,
} from "./helpers.ts";
import { mcpClient, PER_REQUEST, requestMeta } from "./mcp-harness.ts";
import { STANDARDS, official, skillsExtension } from "./mcp-spec.ts";
type McpClient = ReturnType<typeof mcpClient>;

// The tools' own schemas are JSON Schema 2020-12 (the default the specification names), read strictly:
// an unknown keyword or a malformed schema fails the compile.
const toolSchemas = new Ajv2020({
  strict: true,
  allowUnionTypes: true,
  allErrors: true,
});

// The result type of each method, by era: with a handshake, and from `2026-07-28` without one.
const HANDSHAKE_RESULT_OF = {
  initialize: "InitializeResult",
  ping: "EmptyResult",
  "tools/list": "ListToolsResult",
  "tools/call": "CallToolResult",
};
const PER_REQUEST_RESULT_OF = {
  "server/discover": "DiscoverResult",
  "tools/list": "ListToolsResult",
  "tools/call": "CallToolResult",
  "subscriptions/listen": "SubscriptionsListenResult",
};
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";

let srv: Awaited<ReturnType<typeof testServer>>;
let dir: string;
// A stand-in for the engine (`pod run --json`, `pod runs --json`): pod_run and pod_status are called
// like every other tool, and this is what they reach.
let fakeEngine: string;
const RUN = {
  version: 1,
  id: "20261217T120000Z-abcd",
  member: "acme/app",
  command: ["pnpm", "test"],
  exitCode: 0,
  junit: null,
  summary:
    "pod run 20261217T120000Z-abcd in acme/app (host h): `pnpm test` exited 0.",
};
before(async () => {
  srv = await testServer();
  dir = tempDir("cb-mcp-conf-");
  fakeEngine = path.join(dir, "engine.mjs");
  writeFileSync(
    fakeEngine,
    `const a = process.argv.slice(2);\nconst run = ${JSON.stringify(RUN)};\nconsole.log(JSON.stringify(a[1] === "runs" && !a.includes("--run") ? [run] : run));\n`,
  );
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
  // Newest first. The older two are agreed with initialize (an unknown one is answered with the newest of
  // them); `2026-07-28` is named on every request.
  assert.deepEqual(PROTOCOL_VERSIONS, [
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
  ]);
});

test("the check bites: lines the specification forbids fail it under every claimed revision", () => {
  for (const revision of PROTOCOL_VERSIONS) {
    const spec = official(revision);
    const perRequest = revision >= PER_REQUEST;
    const error = { code: -32700, message: "Parse error" };
    // What every result of the revision carries, so each case below fails for the reason it names.
    const base = perRequest ? { resultType: "complete" } : {};
    const cached = perRequest
      ? { ...base, ttlMs: 0, cacheScope: "public" }
      : base;
    assert.ok(
      spec.line({ jsonrpc: "2.0", id: null, error }),
      `${revision}: id null`,
    );
    assert.ok(
      spec.line({ jsonrpc: "2.0", id: 1.5, result: {} }),
      `${revision}: a fractional id`,
    );
    assert.ok(
      spec.line({ jsonrpc: "2.0", id: 1 }),
      `${revision}: neither result nor error`,
    );
    assert.ok(
      spec.line({ jsonrpc: "2.0", id: 1, error: { message: "no code" } }),
      `${revision}: an error without a code`,
    );
    assert.ok(spec.line({ id: 1, result: {} }), `${revision}: no jsonrpc`);
    assert.equal(spec.line({ jsonrpc: "2.0", id: 1, result: base }), null);
    // From `2026-07-28` every result says what kind it is.
    assert.equal(
      spec.line({ jsonrpc: "2.0", id: 1, result: {} }) === null,
      !perRequest,
      `${revision}: a result with no resultType`,
    );
    assert.equal(spec.line({ jsonrpc: "2.0", id: "a", error }), null);
    // An error with no id is a valid line from `2025-11-25` on, and not before.
    assert.equal(
      spec.line({ jsonrpc: "2.0", error }) === null,
      revision >= "2025-11-25",
      `${revision}: an error with no id`,
    );
    assert.ok(
      spec.check("CallToolResult", { ...base, isError: true }),
      `${revision}: a tool result needs content`,
    );
    assert.ok(
      spec.check("CallToolResult", { ...base, content: [{ type: "text" }] }),
      `${revision}: a text block needs text`,
    );
    // Structured content is an object until `2026-07-28`, and any JSON value from it.
    assert.equal(
      spec.check("CallToolResult", {
        ...base,
        content: [],
        structuredContent: [1],
      }) === null,
      perRequest,
      `${revision}: structured content that is an array`,
    );
    assert.equal(spec.check("ListToolsResult", { ...cached, tools: [] }), null);
    assert.ok(
      spec.check("ListToolsResult", { ...cached, tools: [{ name: "x" }] }),
      `${revision}: a tool needs an input schema`,
    );
    assert.ok(
      spec.check("ListToolsResult", {
        ...cached,
        tools: [{ name: "x", inputSchema: { type: "array" } }],
      }),
      `${revision}: an input schema is an object schema`,
    );
    assert.ok(
      spec.check("ListToolsResult", {
        ...cached,
        tools: [
          {
            name: "x",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: "yes" },
          },
        ],
      }),
      `${revision}: a hint is a boolean`,
    );
    const ack = {
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: { _meta: { [SUBSCRIPTION]: 1 }, notifications: {} },
    };
    if (!perRequest) {
      assert.ok(
        spec.check("InitializeResult", {
          protocolVersion: revision,
          capabilities: {},
        }),
        `${revision}: initialize names the server`,
      );
      // No notification is a line this server may write under a revision with a handshake.
      assert.ok(
        spec.line(ack),
        `${revision}: a subscription's acknowledgement`,
      );
      continue;
    }
    assert.equal(spec.line(ack), null);
    assert.ok(
      spec.line({ ...ack, params: { _meta: ack.params._meta } }),
      `${revision}: an acknowledgement says what is honoured`,
    );
    // A list's result and discovery carry caching hints; a graceful end of a subscription names it.
    assert.ok(
      spec.check("ListToolsResult", { ...base, tools: [] }),
      `${revision}: a tool list without caching hints`,
    );
    assert.ok(
      spec.check("DiscoverResult", {
        ...base,
        supportedVersions: [revision],
        capabilities: {},
      }),
      `${revision}: discovery without caching hints`,
    );
    assert.equal(
      spec.check("DiscoverResult", {
        ...cached,
        supportedVersions: [revision],
        capabilities: {},
      }),
      null,
    );
    assert.ok(
      spec.check("SubscriptionsListenResult", base),
      `${revision}: the end of a subscription names it`,
    );
    assert.equal(
      spec.check("SubscriptionsListenResult", {
        ...base,
        _meta: { [SUBSCRIPTION]: 1 },
      }),
      null,
    );
    assert.ok(
      spec.check("UnsupportedProtocolVersionError", {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32022, message: "Unsupported protocol version" },
      }),
      `${revision}: an unsupported version lists the supported ones`,
    );
  }
});

for (const revision of PROTOCOL_VERSIONS) {
  test(`${revision}: every line the server writes is valid under the official schema`, async () => {
    const spec = official(revision);
    const perRequest = revision >= PER_REQUEST;
    const RESULT_OF: Record<string, string> = perRequest
      ? PER_REQUEST_RESULT_OF
      : HANDSHAKE_RESULT_OF;
    // A request that is answered with nothing but a result: a ping, which `2026-07-28` removed, or a list.
    const nothing: [string, object] = perRequest
      ? ["tools/list", {}]
      : ["ping", {}];
    const ws = `conf-${revision.replaceAll("-", "")}`;
    const home = path.join(dir, revision);
    mkdirSync(home, { recursive: true });
    const { origin, c0 } = makeRemote(home);
    const started: McpClient[] = [];
    const start = (agent: string, env = {}) => {
      const c = mcpClient({
        server: srv.url,
        workspace: ws,
        agent,
        root: path.join(home, agent),
        env: { HQ_ORCHESTRATOR: fakeEngine, ...env },
        revision,
      });
      started.push(c);
      return c;
    };
    // One request, its answer checked as a line and as the result type of its method.
    const ask = async (
      c: McpClient,
      method: string | undefined,
      params?: object | null,
      id?: unknown,
    ) => {
      const r = await c.request(method, params, id);
      assert.equal(spec.line(r), null, `${method}: ${JSON.stringify(r)}`);
      if (r.result)
        assert.equal(
          spec.check(RESULT_OF[method!] ?? "EmptyResult", r.result),
          null,
          `${method} result: ${JSON.stringify(r.result).slice(0, 400)}`,
        );
      // From `2026-07-28` every result is complete and names the server.
      if (r.result && perRequest)
        assert.deepEqual(
          [r.result.resultType, r.result._meta[SERVER_INFO].name],
          ["complete", "gateway"],
          method,
        );
      return r;
    };
    // How a client opens: initialize, or from `2026-07-28` (where there is no handshake) server/discover.
    const opening = async (c: McpClient) => {
      if (perRequest) {
        const found = (await ask(c, "server/discover", {})).result;
        assert.deepEqual(found.supportedVersions, PROTOCOL_VERSIONS);
        assert.deepEqual(found.capabilities, { tools: { listChanged: false } });
        return found;
      }
      const init = (
        await ask(c, "initialize", {
          protocolVersion: revision,
          capabilities: {},
          clientInfo: { name: "conformance", version: "0" },
        })
      ).result;
      assert.equal(init.protocolVersion, revision);
      c.notify("notifications/initialized");
      return init;
    };

    // The subscriptions opened under `2026-07-28`, answered once the input closes.
    const listening = [];
    const mcp = start("alice.conf");
    const other = start("bob.conf");
    try {
      // Before the client is known to speak a revision, a line that cannot be read gets no answer at all.
      // Before initialize a ping is answered.
      mcp.raw("{not json");
      if (!perRequest)
        assert.deepEqual((await ask(mcp, "ping", {})).result, {});
      await opening(mcp);
      await opening(other);

      const tools = (await ask(mcp, "tools/list", {})).result.tools;
      assert.equal(tools.length, 22);
      const inputOf = new Map();
      const outputOf = new Map();
      for (const t of tools) {
        inputOf.set(t.name, toolSchemas.compile(t.inputSchema));
        if (t.outputSchema)
          outputOf.set(t.name, toolSchemas.compile(t.outputSchema));
      }

      // One tool call. `ok` says how it must end. The arguments of a call that must work are valid under
      // the tool's own input schema, and what comes back is valid under its output schema.
      const ran = new Set();
      const refused = new Set();
      const call = async (
        c: McpClient,
        name?: unknown,
        args?: unknown,
        { ok = true } = {},
      ) => {
        const r = (await ask(c, "tools/call", { name, arguments: args }))
          .result;
        assert.equal(
          !r.isError,
          ok,
          `${name} ${JSON.stringify(args)}: ${r.content[0].text.slice(0, 300)}`,
        );
        assert.equal(r.content.length, 1);
        assert.equal(r.content[0].type, "text");
        if (!ok) {
          assert.equal(
            r.structuredContent,
            undefined,
            `${name}: a refused call carries no structured content`,
          );
          refused.add(name);
          return r;
        }
        ran.add(name);
        assert.equal(
          inputOf.get(name)(args ?? {}),
          true,
          `${name}: the test's own arguments are valid`,
        );
        if (r.structuredContent !== undefined)
          assert.deepEqual(
            JSON.parse(r.content[0].text),
            r.structuredContent,
            `${name}: the text is the structured content as JSON`,
          );
        const output = outputOf.get(name);
        if (output) {
          assert.ok(
            r.structuredContent,
            `${name} declares an output schema, so its result is structured`,
          );
          assert.equal(
            output(r.structuredContent),
            true,
            `${name}: ${toolSchemas.errorsText(output.errors)}`,
          );
        }
        return r;
      };
      const made = await fetch(`${srv.url}/b`, {
        method: "POST",
        headers: {
          authorization: "Bearer alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: ws }),
      });
      assert.equal(made.status, 201);

      // ---- every tool, working -------------------------------------------------------------------
      await call(mcp, "repo_add", { name: "demo", url: origin });
      await call(mcp, "status", {});
      await call(mcp, "status", { format: "json" });
      await call(mcp, "sync", {});
      await call(other, "sync", {});
      commitAndPush(
        path.join(home, "alice.conf", "demo"),
        "a.txt",
        "a\n",
        "adds a.txt",
      );
      assert.equal(
        (await call(mcp, "publish", { repos: ["demo"] })).structuredContent
          .published[0].changed,
        true,
      );
      // A review of the pushed range c0...HEAD, then its second revision at a new pushed head.
      const opened = (
        await call(mcp, "review_open", {
          repo: "demo",
          base: c0,
          title: "adds a.txt",
          summary: "A new file says hello.",
          reviewers: ["bob"],
        })
      ).structuredContent;
      assert.match(opened.id, /^rv_[0-9a-f]{16}$/);
      assert.deepEqual(
        [opened.revision, opened.path, opened.files],
        [1, `/w/${ws}/reviews/${opened.id}`, 1],
      );
      commitAndPush(
        path.join(home, "alice.conf", "demo"),
        "b.txt",
        "b\n",
        "adds b.txt",
      );
      assert.equal(
        (
          await call(mcp, "review_revise", {
            id: opened.id,
            summary: "Two new files.",
          })
        ).structuredContent.revision,
        2,
      );
      assert.ok(
        (await call(mcp, "peers", {})).structuredContent.peers.some(
          (p: { agent: string }) => p.agent === "bob.conf",
        ),
      );
      const log = (await call(mcp, "events", { since: 0, types: ["head"] }))
        .structuredContent;
      assert.ok(log.events.length >= 2 && log.seq >= 2);
      const posted = (
        await call(mcp, "board_post", {
          channel: "dev",
          text: "who can look at the build?",
        })
      ).structuredContent.message;
      await call(other, "board_reply", { re: posted.id, text: "on it" });
      await call(mcp, "board_channels", {});
      const read = (
        await call(mcp, "board_read", { channel: "dev", limit: 10 })
      ).structuredContent;
      assert.equal(read.threads.length, 1);
      assert.equal(
        (await call(mcp, "board_read", { channel: "dev", after: read.cursor }))
          .structuredContent.threads.length,
        0,
      );
      await call(mcp, "board_thread", { id: posted.id });
      assert.equal(
        (await call(mcp, "board_search", { text: "nobody wrote this" }))
          .structuredContent.messages.length,
        0,
      );
      const task = (
        await call(mcp, "board_task_create", {
          channel: "work",
          text: "fix the build",
        })
      ).structuredContent.task;
      await call(mcp, "board_tasks", { channel: "work", state: "ready" });
      const held = (
        await call(mcp, "board_task_claim", { id: task.id, lease: 300 })
      ).structuredContent;
      await call(mcp, "board_task_release", {
        id: task.id,
        epoch: held.claim.epoch,
        token: held.claim.token,
      });
      const again = (await call(mcp, "board_task_claim", { channel: "work" }))
        .structuredContent;
      assert.equal(again.task.id, task.id);
      // Nothing ready: a null task and no claim, which the output schema allows.
      assert.equal(
        (await call(mcp, "board_task_claim", { channel: "work" }))
          .structuredContent.task,
        null,
      );
      await call(mcp, "board_task_complete", {
        id: task.id,
        epoch: again.claim.epoch,
        token: again.claim.token,
        body: "green again",
      });
      await call(mcp, "repo_add", {
        name: "second",
        url: "https://example.invalid/second.git",
      });
      await call(mcp, "repo_remove", { name: "second" });
      assert.equal(
        (
          await call(mcp, "pod_run", {
            host: "h",
            user: "alice",
            command: ["pnpm", "test"],
            junit: ["junit.xml"],
            keep: false,
            post: "dev",
          })
        ).structuredContent.exitCode,
        0,
      );
      assert.equal(
        (await call(mcp, "pod_status", { run: RUN.id })).structuredContent
          .runs[0].id,
        RUN.id,
      );
      assert.deepEqual(
        [...ran].sort(),
        tools.map((t: { name: unknown }) => t.name).sort(),
        "every tool was called and worked",
      );

      // ---- reading changes nothing ---------------------------------------------------------------
      // The tools marked read-only leave the workspace's log and the board exactly where they were.
      const readOnly = tools
        .filter(
          (t: { annotations: { readOnlyHint: unknown } }) =>
            t.annotations.readOnlyHint,
        )
        .map((t: { name: unknown }) => t.name);
      assert.deepEqual(readOnly, [
        "board_channels",
        "board_read",
        "board_thread",
        "board_search",
        "board_tasks",
        "status",
        "peers",
        "events",
        "pod_status",
      ]);
      const mark = async () => {
        const seq = (
          await (await fetch(`${srv.url}/w/${ws}/events?since=0`))
            .text()
            .then(JSON.parse)
        ).seq;
        const board = (
          await (
            await fetch(`${srv.url}/b/${ws}/channels`, {
              headers: { authorization: "Bearer alice" },
            })
          )
            .text()
            .then(JSON.parse)
        ).cursor;
        return { seq, board };
      };
      const beforeReads = await mark();
      assert.ok(beforeReads.seq > 0 && beforeReads.board);
      const readArgs: Record<string, object> = {
        status: { format: "json" },
        events: { since: 0 },
        board_read: { channel: "dev" },
        board_thread: { id: posted.id },
        board_search: { text: "build" },
        board_tasks: {},
      };
      for (const name of readOnly) await call(mcp, name, readArgs[name] ?? {});
      assert.deepEqual(
        await mark(),
        beforeReads,
        "a read-only tool changed something",
      );
      // The check can see a change: one post moves the board's mark.
      await call(mcp, "board_post", { channel: "dev", text: "a write" });
      assert.notDeepEqual(await mark(), beforeReads);

      // ---- every way a call is refused -----------------------------------------------------------
      // Arguments the tool's own schema refuses come back as tool errors: the server holds the schema it
      // publishes. An unknown argument is refused by every tool.
      for (const t of tools) {
        assert.equal(
          inputOf.get(t.name)({ nope: 1 }),
          false,
          `${t.name}'s schema allows no unknown argument`,
        );
        await call(mcp, t.name, { nope: 1 }, { ok: false });
      }
      assert.deepEqual(
        [...refused].sort(),
        tools.map((t: { name: unknown }) => t.name).sort(),
      );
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
        ["review_open", { title: "no repo", summary: "s" }],
        ["review_open", { repo: "demo", summary: "s", reviewers: "bob" }],
        ["review_open", { repo: "demo" }],
        ["review_revise", { repo: "demo", summary: "s" }],
        ["pod_run", { host: "h", user: "alice", command: "pnpm test" }],
        ["pod_run", { host: "h", command: ["pnpm", "test"] }],
        [
          "pod_run",
          { host: "h", user: "alice", command: ["true"], keep: "yes" },
        ],
        ["pod_status", { run: 1 }],
      ]) {
        assert.equal(
          inputOf.get(name)(args),
          false,
          `${name} ${JSON.stringify(args)} is invalid under the published schema`,
        );
        await call(mcp, name, args, { ok: false });
      }
      // The one rule a schema here does not say (it is in the description): a claim names a task or a channel.
      await call(mcp, "board_task_claim", {}, { ok: false });
      // pod_run's rules the schema does not say: a command names a program, and one place to post.
      await call(
        mcp,
        "pod_run",
        { host: "h", user: "alice", command: [] },
        { ok: false },
      );
      await call(
        mcp,
        "pod_run",
        { host: "h", user: "alice", command: ["true"], post: "dev", re: "1" },
        { ok: false },
      );
      await call(mcp, "status", "text", { ok: false }); // arguments that are not an object
      // What the gateway or the board refuses is a tool error too, with the reason.
      await call(mcp, "board_thread", { id: "999999" }, { ok: false });
      await call(
        mcp,
        "board_post",
        { channel: "dev", text: "" },
        { ok: false },
      );
      await call(mcp, "repo_remove", { name: "never-there" }, { ok: false });
      await call(mcp, "publish", { repos: ["never-there"] }, { ok: false });
      await call(
        other,
        "board_task_complete",
        { id: task.id, epoch: 99, token: "not-the-claim" },
        { ok: false },
      );
      await call(
        mcp,
        "review_revise",
        { id: "rv_0000000000000000", summary: "s" },
        { ok: false },
      );
      // The pod refuses a range that is not pushed, before anything is sent.
      const demo = path.join(home, "alice.conf", "demo");
      writeFileSync(path.join(demo, "c.txt"), "c\n");
      git(demo, "add", ".");
      git(demo, "commit", "-q", "-m", "not pushed");
      const unpushed = await call(
        mcp,
        "review_open",
        { repo: "demo", base: c0, summary: "s" },
        { ok: false },
      );
      assert.match(
        unpushed.content[0].text,
        /^HEAD \([0-9a-f]+\) is on no remote branch: push it first/,
      );

      // Protocol errors, each with the code the specification names.
      const code = async (method: string, params: object | null) =>
        (await ask(mcp, method, params)).error?.code;
      assert.equal(
        await code("tools/call", { name: "nope", arguments: {} }),
        -32602,
        "an unknown tool",
      );
      assert.equal(await code("tools/call", {}), -32602, "no tool name");
      assert.equal(await code("tools/call", null), -32602);
      assert.equal(
        await code("tools/call", [1]),
        -32602,
        "params that are not an object",
      );
      assert.equal(
        await code("tools/list", { cursor: "nope" }),
        -32602,
        "an unknown cursor",
      );
      assert.equal(
        await code("tools/frobnicate", {}),
        -32601,
        "an unknown method",
      );
      assert.equal(
        await code("resources/list", {}),
        -32601,
        "a capability the server does not declare",
      );
      const invalid = await ask(mcp, undefined, undefined, "no method");
      assert.equal(invalid.error.code, -32600);
      // A string id is echoed as a string, a number as a number.
      assert.equal(
        (await mcp.request(...nothing, "a-string-id")).id,
        "a-string-id",
      );
      if (!perRequest) {
        assert.equal(
          await code("initialize", {}),
          -32602,
          "no protocol version",
        );
        // A request of a newer revision names it in _meta; without it, its method is unknown here.
        assert.equal(
          await code("server/discover", {}),
          -32601,
          "a method of a newer revision",
        );
      } else {
        // The handshake and ping are not of this revision.
        assert.equal(
          await code("initialize", {
            protocolVersion: revision,
            capabilities: {},
            clientInfo: { name: "conformance", version: "0" },
          }),
          -32601,
          "initialize",
        );
        assert.equal(await code("ping", {}), -32601, "ping");
        // A revision the server does not speak per request: the error lists the ones it does.
        for (const asked of ["1999-01-01", "2025-11-25"]) {
          const r = await ask(mcp, "tools/list", { _meta: requestMeta(asked) });
          assert.equal(
            spec.check("UnsupportedProtocolVersionError", r),
            null,
            JSON.stringify(r),
          );
          assert.deepEqual(r.error.data, {
            supported: PROTOCOL_VERSIONS,
            requested: asked,
          });
        }
        // The _meta every request needs: a revision as a string, and the client's capabilities.
        const noCapabilities: Record<string, unknown> = requestMeta(revision);
        delete noCapabilities["io.modelcontextprotocol/clientCapabilities"];
        assert.equal(
          await code("tools/list", { _meta: noCapabilities }),
          -32602,
          "no client capabilities",
        );
        assert.equal(
          await code("tools/list", {
            _meta: {
              ...requestMeta(revision),
              "io.modelcontextprotocol/protocolVersion": 20260728,
            },
          }),
          -32602,
          "a revision that is not a string",
        );

        // A subscription: acknowledged with nothing honoured (no list here ever changes), then quiet. One
        // is cancelled by the client and gets no line after its acknowledgement; the other stays open
        // until the input closes, and is answered then.
        const acks = (sub: number) =>
          mcp.lines
            .map((l) => JSON.parse(l))
            .filter(
              (m) =>
                m.method === "notifications/subscriptions/acknowledged" &&
                m.params._meta[SUBSCRIPTION] === sub,
            );
        const held = mcp.nextId;
        const kept = mcp.request("subscriptions/listen", {
          notifications: {
            toolsListChanged: true,
            resourcesListChanged: true,
            resourceSubscriptions: ["skill://hq/probe/SKILL.md"],
          },
        });
        await waitFor(() => acks(held).length === 1, {
          what: "the acknowledgement",
        });
        assert.deepEqual(acks(held)[0].params.notifications, {});
        const dropped = mcp.nextId;
        mcp.request("subscriptions/listen", { notifications: {} });
        await waitFor(() => acks(dropped).length === 1, {
          what: "the second acknowledgement",
        });
        mcp.notify("notifications/cancelled", {
          requestId: dropped,
          reason: "done listening",
        });
        await waitFor(() => /cancelled: done listening/.test(mcp.stderr), {
          what: "the subscription's cancellation",
        });
        await ask(mcp, ...nothing);
        assert.equal(
          mcp.lines.filter((l) => [held, dropped].includes(JSON.parse(l).id))
            .length,
          0,
          "an open subscription is not answered",
        );
        for (const notifications of [
          undefined,
          "all",
          { toolsListChanged: "yes" },
          { resourceSubscriptions: "skill://x" },
        ]) {
          assert.equal(
            await code("subscriptions/listen", { notifications }),
            -32602,
            `notifications ${JSON.stringify(notifications)}`,
          );
        }
        listening.push({ held, dropped, kept });
      }

      // Requests whose id cannot be read. From `2025-11-25` each gets an error with no id; before it
      // there is no valid line for them, so there is none.
      const unread = [
        "{still not json",
        "[]",
        "7",
        '{"jsonrpc":"2.0","id":null,"method":"ping"}',
        '{"jsonrpc":"2.0","id":true,"method":"ping"}',
        '{"jsonrpc":"2.0","id":2.5,"method":"tools/list"}',
      ];
      const n = mcp.lines.length;
      for (const line of unread) mcp.raw(line);
      await ask(mcp, ...nothing);
      const withoutId = mcp.lines
        .slice(n)
        .filter((l) => !("id" in JSON.parse(l)));
      assert.equal(
        withoutId.length,
        revision >= "2025-11-25" ? unread.length : 0,
      );
      assert.equal(mcp.lines.length, n + 1 + withoutId.length);

      // A cancelled call: no line with its id is ever written.
      const seq = (await call(mcp, "events", { since: 0 })).structuredContent
        .seq;
      const cancelled = mcp.nextId;
      mcp.request("tools/call", {
        name: "events",
        arguments: { since: seq, wait_ms: 20000 },
      });
      await sleep(200);
      mcp.notify("notifications/cancelled", {
        requestId: cancelled,
        reason: "moved on",
      });
      await waitFor(() => /cancelled: moved on/.test(mcp.stderr), {
        what: "the cancellation",
      });
      await ask(mcp, ...nothing);

      // A server that cannot be reached, with a sign-in that cannot be checked: the protocol is answered
      // and a tool call says why it did nothing.
      const lost = start("carol.conf", {
        GATEWAY_SERVER: "http://127.0.0.1:1",
        GATEWAY_TOKEN: "t-unchecked",
      });
      await opening(lost);
      await ask(lost, "tools/list", {});
      await call(lost, "status", {}, { ok: false });
      // Under a person's name: the same, with that reason.
      const person = start("dave");
      await opening(person);
      assert.match(
        (
          await call(
            person,
            "board_post",
            { channel: "dev", text: "as a person" },
            { ok: false },
          )
        ).content[0].text,
        /is a person, not an agent/,
      );

      for (const c of started) assert.equal(await c.close(), 0);
      // A subscription still open when the input closed ended gracefully: its answer names it.
      for (const { held, kept } of listening) {
        const end = await kept;
        assert.equal(spec.line(end), null);
        assert.equal(spec.check("SubscriptionsListenResult", end.result), null);
        assert.equal(end.result._meta[SUBSCRIPTION], held);
      }

      // ---- every line, as it was written ---------------------------------------------------------
      let lines = 0;
      for (const c of started) {
        for (const raw of c.lines) {
          const msg = JSON.parse(raw);
          assert.equal(
            spec.line(msg),
            null,
            `${revision}: ${raw.slice(0, 400)}`,
          );
          assert.notEqual(msg.id, null, raw);
          if (c === mcp)
            assert.notEqual(
              msg.id,
              cancelled,
              "a cancelled request was answered",
            );
          if (c === mcp)
            for (const { dropped } of listening)
              assert.notEqual(
                msg.id,
                dropped,
                "a cancelled subscription was answered",
              );
          lines++;
        }
      }
      assert.ok(lines > 80, `${lines} lines checked`);
    } finally {
      for (const c of started) if (c.child.exitCode === null) c.child.kill();
    }
  });
}

// `coordinator mcp --skills`: the HQ's `.hq/.agents/skills`, served under the skills extension
// (tests/standards/mcp-skills/) on base revision `2026-07-28`. The server runs in an HQ of its own, laid out
// as an adopter's is (`.hq/factory.yml`, `.hq/.agents/skills`), holding a copy of this checkout's own skills
// (whatever they are in this tree, the HQ's default skills among them) and `probe`, a skill made here with a
// script and a binary file, so a change can be made while it runs. Every line it writes is checked against
// the base revision's schema, each skills result against the extension's own definitions, and each
// resource result against the base's.
test(`${PER_REQUEST} with --skills: the HQ's skills, every line valid under the base schema and the skills extension's`, async () => {
  const spec = official(PER_REQUEST);
  const ext = skillsExtension();
  const checkout = path.join(dir, "skills-checkout");
  const hqSkills = path.join(checkout, ".hq", ".agents", "skills");
  mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const own = path.resolve(projectRoot, "..", "..", ".agents", "skills");
  cpSync(own, hqSkills, { recursive: true });
  writeFileSync(path.join(checkout, ".hq", "factory.yml"), "version: 1\n");
  mkdirSync(path.join(hqSkills, "probe", "scripts"), { recursive: true });
  writeFileSync(
    path.join(hqSkills, "probe", "SKILL.md"),
    "---\nname: probe\ndescription: Run the probe.\n---\n\n# Probe\n",
  );
  writeFileSync(
    path.join(hqSkills, "probe", "scripts", "run.mjs"),
    "console.log('probe');\n",
  );
  writeFileSync(
    path.join(hqSkills, "probe", "scripts", "data.bin"),
    Buffer.from([0, 255, 1, 254]),
  );
  const names = readdirSync(hqSkills, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const defaults = JSON.parse(
    readFileSync(
      path.resolve(
        projectRoot,
        "..",
        "..",
        "packages",
        "orchestrator",
        "standards",
        "hq",
        "hq.json",
      ),
      "utf8",
    ),
  ).skills.defaults;
  const mcp = mcpClient({
    server: srv.url,
    workspace: "conf-skills",
    agent: "alice.skills",
    root: path.join(dir, "skills-root"),
    revision: PER_REQUEST,
    args: ["--skills"],
    cwd: checkout,
    env: { FACTORY_ROOT: "" },
  });
  const older = mcpClient({
    server: srv.url,
    workspace: "conf-skills",
    agent: "bob.skills",
    root: path.join(dir, "skills-root-b"),
    args: ["--skills"],
    cwd: checkout,
    env: { FACTORY_ROOT: "" },
  });
  try {
    // One request: a valid line; a result is complete, names the server, and is valid under its type.
    const RESULT: Record<string, [Pick<typeof spec, "check">, string]> = {
      "server/discover": [spec, "DiscoverResult"],
      "skills/list": [ext, "ListSkillsResult"],
      "skills/get": [ext, "GetSkillResult"],
      "resources/list": [spec, "ListResourcesResult"],
      "resources/templates/list": [spec, "ListResourceTemplatesResult"],
      "resources/read": [spec, "ReadResourceResult"],
    };
    const ask = async (method: string, params: Record<string, unknown>) => {
      const r = await mcp.request(method, params);
      assert.equal(
        spec.line(r),
        null,
        `${method}: ${JSON.stringify(r).slice(0, 400)}`,
      );
      if (r.result) {
        const [schema, type] = RESULT[method]!;
        assert.equal(
          schema.check(type, r.result),
          null,
          `${method} result: ${JSON.stringify(r.result).slice(0, 400)}`,
        );
        assert.deepEqual(
          [r.result.resultType, r.result._meta[SERVER_INFO].name],
          ["complete", "gateway"],
          method,
        );
      }
      return r;
    };
    // The extension's check bites: an entry with no manifest, or a file with no digest, is refused.
    const entry = {
      uri: "skill://hq/x/SKILL.md",
      frontmatter: { name: "x", description: "d" },
      resources: [
        { uri: "skill://hq/x/SKILL.md", digest: "sha256:00", size: 1 },
      ],
    };
    const page = (
      skills:
        | {
            resources: undefined;
            uri: string;
            frontmatter: { name: string; description: string };
          }[]
        | {
            resources: { uri: string; size: number }[];
            uri: string;
            frontmatter: { name: string; description: string };
          }[],
    ) => ({
      resultType: "complete",
      skills,
      ttlMs: 0,
      cacheScope: "private",
    });
    assert.equal(ext.check("ListSkillsResult", page([entry])), null);
    assert.ok(
      ext.check("ListSkillsResult", page([{ ...entry, resources: undefined }])),
      "an entry needs its resources",
    );
    assert.ok(
      ext.check(
        "ListSkillsResult",
        page([{ ...entry, resources: [{ uri: entry.uri, size: 1 }] }]),
      ),
      "a file needs its digest",
    );
    assert.ok(
      ext.check("GetSkillResult", {
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
      }),
      "a skill result names the skill",
    );

    const found = (await ask("server/discover", {})).result;
    assert.deepEqual(found.capabilities, {
      tools: { listChanged: false },
      resources: { listChanged: true },
      extensions: { "io.modelcontextprotocol/skills": {} },
    });
    assert.match(found.instructions, /skill:\/\/hq\/<name>\/SKILL\.md/);

    // skills/list names every skill folder of the HQ, the default skills among them.
    const listed = (await ask("skills/list", {})).result;
    assert.equal(listed.ttlMs, 0);
    assert.deepEqual(
      listed.skills.map(
        (k: { frontmatter: { name: unknown } }) => k.frontmatter.name,
      ),
      names,
    );
    for (const d of [...defaults, "probe"]) assert.ok(names.includes(d), d);
    for (const skill of listed.skills) {
      assert.equal(skill.uri, `skill://hq/${skill.frontmatter.name}/SKILL.md`);
      assert.ok(
        skill.resources.some((r: { uri: unknown }) => r.uri === skill.uri),
        `${skill.uri}: the manifest lists SKILL.md`,
      );
      assert.deepEqual(
        (await ask("skills/get", { uri: skill.uri })).result.skill,
        skill,
      );
      // Each file of the manifest reads back as the bytes it describes.
      for (const r of skill.resources) {
        const [c] = (await ask("resources/read", { uri: r.uri })).result
          .contents;
        const bytes =
          c.text !== undefined
            ? Buffer.from(c.text, "utf8")
            : Buffer.from(c.blob, "base64");
        assert.equal(bytes.length, r.size, r.uri);
        assert.equal(
          `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          r.digest,
          r.uri,
        );
        if (r.uri === skill.uri) assert.equal(c.mimeType, "text/markdown");
      }
    }
    const resources = (await ask("resources/list", {})).result.resources;
    assert.deepEqual(
      resources.map((r: { uri: unknown }) => r.uri),
      listed.skills.flatMap((k: { resources: { uri: unknown }[] }) =>
        k.resources.map((r: { uri: unknown }) => r.uri),
      ),
    );
    assert.deepEqual(
      (await ask("resources/templates/list", {})).result.resourceTemplates,
      [],
    );

    // What is not served is refused with Invalid params, and a path never leaves .agents/skills.
    for (const uri of [
      "skill://hq/nope/SKILL.md",
      "skill://hq/probe",
      "skill://hq/probe/README.md",
      "skill://hq/probe/../setup/SKILL.md",
      "skill://hq/../../.git/config",
      "skill://hq/../../factory.yml",
      "skill://hq/probe/%2e%2e/setup/SKILL.md",
      "skill://hq//etc/passwd",
      "file:///etc/passwd",
      "skill://other/probe/SKILL.md",
    ]) {
      assert.equal(
        (await ask("resources/read", { uri })).error?.code,
        -32602,
        uri,
      );
    }
    for (const uri of [
      "skill://hq/nope/SKILL.md",
      "skill://hq/probe/scripts/run.mjs",
      "skill://hq/probe",
      7,
    ])
      assert.equal(
        (await ask("skills/get", { uri })).error?.code,
        -32602,
        String(uri),
      );
    assert.equal(
      (await ask("skills/list", { cursor: "x" })).error?.code,
      -32602,
      "an unknown cursor",
    );
    assert.equal(
      (await ask("resources/directory/read", { uri: "skill://hq/probe" })).error
        ?.code,
      -32601,
      "directoryRead is not declared",
    );

    // The script reads back as text, the binary file as base64.
    assert.deepEqual(
      (
        await ask("resources/read", { uri: "skill://hq/probe/scripts/run.mjs" })
      ).result.contents.map((c: { mimeType: unknown; text: unknown }) => [
        c.mimeType,
        c.text,
      ]),
      [["text/javascript", "console.log('probe');\n"]],
    );
    assert.deepEqual(
      (
        await ask("resources/read", {
          uri: "skill://hq/probe/scripts/data.bin",
        })
      ).result.contents.map((c: { mimeType: unknown; blob: unknown }) => [
        c.mimeType,
        c.blob,
      ]),
      [
        [
          "application/octet-stream",
          Buffer.from([0, 255, 1, 254]).toString("base64"),
        ],
      ],
    );

    // A client that listens for list changes is sent one when a skill changes, and the list says how.
    const held = mcp.nextId;
    const kept = mcp.request("subscriptions/listen", {
      notifications: {
        resourcesListChanged: true,
        toolsListChanged: true,
        resourceSubscriptions: ["skill://hq/probe/SKILL.md"],
      },
    });
    const seen = (method: string) =>
      mcp.lines
        .map((l) => JSON.parse(l))
        .filter(
          (m) =>
            m.method === method && m.params?._meta?.[SUBSCRIPTION] === held,
        );
    await waitFor(
      () => seen("notifications/subscriptions/acknowledged").length === 1,
      { what: "the acknowledgement" },
    );
    assert.deepEqual(
      seen("notifications/subscriptions/acknowledged")[0].params.notifications,
      { resourcesListChanged: true },
    );
    writeFileSync(
      path.join(hqSkills, "probe", "SKILL.md"),
      "---\nname: probe\ndescription: Changed while the session runs.\n---\n\n# Probe\n",
    );
    await waitFor(
      () => seen("notifications/resources/list_changed").length === 1,
      { what: "the list change", timeoutMs: 10_000 },
    );
    const after = (await ask("skills/list", {})).result.skills.find(
      (k: { frontmatter: { name: string } }) => k.frontmatter.name === "probe",
    );
    assert.equal(
      after.frontmatter.description,
      "Changed while the session runs.",
    );

    // A client that agrees an older revision with initialize gets what it always did.
    const init = await older.init();
    assert.deepEqual(init.result.capabilities, {
      tools: { listChanged: false },
    });
    assert.equal(
      (await older.request("resources/list", {})).error?.code,
      -32601,
    );

    assert.equal(await mcp.close(), 0);
    assert.equal(await older.close(), 0);
    assert.equal((await kept).result._meta[SUBSCRIPTION], held);
    let lines = 0;
    for (const raw of mcp.lines) {
      assert.equal(spec.line(JSON.parse(raw)), null, raw.slice(0, 400));
      lines++;
    }
    assert.ok(lines > 30, `${lines} lines checked`);
  } finally {
    for (const c of [mcp, older]) if (c.child.exitCode === null) c.child.kill();
  }
});
