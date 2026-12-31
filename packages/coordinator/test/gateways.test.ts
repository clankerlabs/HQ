// One person, several gateways: a board is named by the gateway it lives on, every gateway is spoken to
// with its own sign-in, and a token is never sent to a gateway that did not mint it. Two real HTTP servers
// stand in for the two teams' gateways and record what each one is sent.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { listen, standIn, tempDir } from "@clankerlabs/common/testing";
import { createClient } from "../src/client/client.ts";
import {
  listSignIns,
  saveCredential,
  signedInServers,
  tokenFor,
} from "../src/client/credentials.ts";
import { parseBoardAddress, sameServer } from "../src/client/gateways.ts";
import { runBoard } from "../src/commands/board.ts";
import { runMcp } from "../src/mcp/server.ts";

const TOKEN_A = "cbt_team_a";
const TOKEN_B = "cbt_team_b";
const AGENT_B = "cbt_agent_b";

/** A gateway that records every request it gets (path and bearer) and answers like one. */
async function gateway(
  name: string,
  { boards = [], redirectTo }: { boards?: string[]; redirectTo?: string } = {},
) {
  const seen: {
    method: string | undefined;
    url: string | undefined;
    bearer: string | null;
    body: string;
  }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const bearer =
        /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
      seen.push({ method: req.method, url: req.url, bearer, body });
      const send = (
        status: number,
        value: Record<string, unknown>,
        headers = {},
      ) => {
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        res.end(JSON.stringify(value));
      };
      if (redirectTo && req.url === "/b")
        return send(302, {}, { location: `${redirectTo}/b` });
      const known = {
        [TOKEN_A]: { login: "ada", agent: "ada" },
        [TOKEN_B]: { login: "ada", agent: "ada" },
        [AGENT_B]: { login: "ada", agent: "ada.pod" },
      }[bearer ?? ""];
      if (req.url === "/auth/whoami")
        return known
          ? send(200, known)
          : send(401, { error: { code: "unauthorized", message: "sign in" } });
      if (!known)
        return send(401, {
          error: { code: "unauthorized", message: "sign in" },
        });
      if (req.method === "GET" && req.url === "/b")
        return send(200, {
          boards: boards.map((n) => ({ name: n, creator: null })),
        });
      if (req.method === "POST" && req.url === "/b")
        return send(200, {
          board: { name: JSON.parse(body).name },
          created: true,
        });
      if (req.method === "GET" && /^\/b\/[a-z0-9-]+\/channels/.test(req.url!))
        return send(200, { channels: [{ path: `${name}-dev` }] });
      return send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  const { url } = await listen(server);
  return {
    name,
    url,
    seen,
    close: () => new Promise((r) => server.close(r)),
  };
}

const lines = () => {
  const chunks: string[] = [];
  return {
    write: (c: unknown) => chunks.push(String(c)),
    text: () => chunks.join(""),
    json: () =>
      chunks
        .join("")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
  };
};

let home: string;
let A: Awaited<ReturnType<typeof gateway>>;
let B: Awaited<ReturnType<typeof gateway>>;
const env = () => ({ GATEWAY_CONFIG_DIR: home, PATH: process.env.PATH });
const only = (
  g: {
    name: string;
    url: string;
    seen: {
      method: string | undefined;
      url: string | undefined;
      bearer: string | null;
      body: string;
    }[];
    close: () => Promise<unknown>;
  },
  token: string,
) =>
  g.seen.every(
    (r: { bearer: unknown }) => r.bearer === token || r.bearer === null,
  );

before(async () => {
  home = tempDir("coordinator-gateways-");
  process.env.GATEWAY_CONFIG_DIR = home;
  A = await gateway("a", { boards: ["acme"] });
  B = await gateway("b", { boards: ["beta", "ops"] });
});
after(async () => {
  await A.close();
  await B.close();
  rmSync(home, { recursive: true, force: true });
  delete process.env.GATEWAY_CONFIG_DIR;
});

test("a board address names its gateway: a name, name@origin, or the address `board url` prints", () => {
  const here = "https://api.acme.example";
  assert.deepEqual(parseBoardAddress("Ops", { server: here }), {
    server: here,
    board: "ops",
    home: true,
  });
  assert.deepEqual(
    parseBoardAddress("ops@https://api.beta.example/", { server: here }),
    { server: "https://api.beta.example", board: "ops", home: false },
  );
  assert.deepEqual(
    parseBoardAddress("https://api.beta.example/b/ops", { server: here }),
    { server: "https://api.beta.example", board: "ops", home: false },
  );
  // The same gateway written another way is the same gateway.
  assert.equal(
    parseBoardAddress("ops@https://API.acme.example", { server: here }).home,
    true,
  );
  assert.equal(
    sameServer("https://api.acme.example/", "https://API.acme.example"),
    true,
  );
  assert.equal(
    sameServer("https://api.acme.example", "https://api.acme.example:8443"),
    false,
  );
  // A bad address says what to write.
  for (const bad of [
    "",
    "ops@ftp://x",
    "ops@nothing",
    "https://api.beta.example/boards/ops",
    "https://api.beta.example/b/ops?x=1",
    "Not Valid",
  ]) {
    assert.throws(
      () => parseBoardAddress(bad, { server: here }),
      /board|gateway/,
      bad,
    );
  }
  assert.throws(
    () =>
      parseBoardAddress("https://user:pw@api.beta.example/b/ops", {
        server: here,
      }),
    /not a board address/,
  );
});

test("saved sign-ins are per gateway: signing out of one leaves the other", async () => {
  saveCredential(
    A.url,
    { token: TOKEN_A, token_id: "ta", login: "ada", agent: "ada" },
    env(),
  );
  saveCredential(
    B.url,
    { token: TOKEN_B, token_id: "tb", login: "ada", agent: "ada" },
    env(),
  );
  assert.deepEqual(
    signedInServers(env())
      .map((s) => s.server)
      .sort(),
    [A.url, B.url].sort(),
  );
  assert.ok(
    signedInServers(env()).every((s) => s.login === "ada" && !("token" in s)),
    "the list never carries a token",
  );
  const live = await listSignIns({ env: env() });
  assert.deepEqual(
    live.map((s) => s.signed_in),
    [true, true],
  );
  // The address written with a trailing slash finds the same login. finds the same login.
  assert.equal(tokenFor(`${A.url}/`, { env: env() }), TOKEN_A);

  saveCredential(A.url, null, env());
  assert.deepEqual(
    signedInServers(env()).map((s) => s.server),
    [B.url],
  );
  assert.equal(tokenFor(B.url, { env: env() }), TOKEN_B);
  assert.equal(tokenFor(A.url, { env: env() }), "");
  saveCredential(
    A.url,
    { token: TOKEN_A, token_id: "ta", login: "ada", agent: "ada" },
    env(),
  );
});

test("the home gateway's token is never the answer for another origin", () => {
  const home_ = { server: A.url, token: "cbt_home" };
  assert.equal(tokenFor(A.url, { home: home_, env: env() }), "cbt_home");
  assert.equal(
    tokenFor(B.url, { home: home_, env: env() }),
    TOKEN_B,
    "B gets B's own login, not the home token",
  );
  assert.equal(
    tokenFor("http://127.0.0.1:9", { home: home_, env: env() }),
    "",
    "a gateway with no login gets no token at all",
  );
});

test("board list --all lists every gateway signed in to, each row naming its gateway", async () => {
  A.seen.length = 0;
  B.seen.length = 0;
  const out = lines();
  const err = lines();
  const code = await runBoard(
    ["list", "--all"],
    standIn({
      server: A.url,
      token: TOKEN_A,
      workspace: "acme",
      root: home,
      agent: "ada",
    }),
    { env: env(), stdout: standIn(out), stderr: standIn(err) },
  );
  assert.equal(code, 0, err.text());
  assert.deepEqual(
    out
      .json()
      .map((b) => [b.server, b.name])
      .sort(),
    [
      [A.url, "acme"],
      [B.url, "beta"],
      [B.url, "ops"],
    ].sort(),
  );
  assert.ok(only(A, TOKEN_A), "A saw A's token only");
  assert.ok(only(B, TOKEN_B), "B saw B's token only");
  // Without --all it is the one gateway, in the shape it always was (no `server` field).
  const one = lines();
  assert.equal(
    await runBoard(
      ["list"],
      standIn({
        server: A.url,
        token: TOKEN_A,
        workspace: "acme",
        root: home,
        agent: "ada",
      }),
      { env: env(), stdout: standIn(one), stderr: standIn(lines()) },
    ),
    0,
  );
  assert.deepEqual(one.json(), [{ name: "acme", creator: null }]);
});

test("a gateway that has forgotten you is said, with the command to sign in again, and the others still list", async () => {
  saveCredential(
    B.url,
    { token: "cbt_expired", token_id: "tx", login: "ada", agent: "ada" },
    env(),
  );
  const out = lines();
  const err = lines();
  const code = await runBoard(
    ["list", "--all"],
    standIn({ server: A.url, token: TOKEN_A, workspace: "acme", root: home }),
    { env: env(), stdout: standIn(out), stderr: standIn(err) },
  );
  assert.equal(code, 1);
  assert.deepEqual(
    out.json().map((b) => b.name),
    ["acme"],
  );
  assert.match(
    err.text(),
    new RegExp(
      `${B.url.replace(/[.]/g, "\\.")}: not signed in \\(sign in again with \`hq login --server ${B.url.replace(/[.]/g, "\\.")}\``,
    ),
  );
  saveCredential(
    B.url,
    { token: TOKEN_B, token_id: "tb", login: "ada", agent: "ada" },
    env(),
  );
});

test("a board named on another gateway is spoken to with that gateway's login, never GATEWAY_TOKEN", async () => {
  B.seen.length = 0;
  A.seen.length = 0;
  const out = lines();
  const err = lines();
  // GATEWAY_TOKEN is A's; the board is B's.
  const code = await runBoard(
    ["--board", `ops@${B.url}`, "create", "ideas"],
    standIn({ server: A.url, token: TOKEN_A, workspace: "acme", root: home }),
    {
      env: { ...env(), GATEWAY_TOKEN: TOKEN_A },
      stdout: standIn(out),
      stderr: standIn(err),
    },
  );
  assert.equal(code, 0, err.text());
  assert.ok(
    B.seen.length > 0 && B.seen.every((r) => r.bearer === TOKEN_B),
    JSON.stringify(B.seen),
  );
  assert.equal(A.seen.length, 0, "A was not asked");
  // `url` names B's address.
  const url = lines();
  await runBoard(
    ["--board", `ops@${B.url}`, "url"],
    standIn({ server: A.url, token: TOKEN_A, workspace: "acme", root: home }),
    { env: env(), stdout: standIn(url), stderr: standIn(lines()) },
  );
  assert.equal(url.text().trim(), `${B.url}/b/ops`);
  // The address `board url` prints works as it is.
  const again = lines();
  await runBoard(
    ["--board", `${B.url}/b/ops`, "url"],
    standIn({ server: A.url, token: TOKEN_A, workspace: "acme", root: home }),
    { env: env(), stdout: standIn(again), stderr: standIn(lines()) },
  );
  assert.equal(again.text().trim(), `${B.url}/b/ops`);
});

test("a gateway with no saved login gets no token, and the person is told how to sign in", async () => {
  const lonely = await gateway("c", { boards: ["gamma"] });
  try {
    const err = lines();
    const code = await runBoard(
      ["--board", `x@${lonely.url}`, "create", "y"],
      standIn({ server: A.url, token: TOKEN_A, workspace: "acme", root: home }),
      {
        env: { ...env(), GATEWAY_TOKEN: TOKEN_A },
        stdout: standIn(lines()),
        stderr: standIn(err),
      },
    );
    assert.equal(code, 1);
    assert.match(
      err.text(),
      /sign in to http:\/\/127\.0\.0\.1:\d+ first with `hq login --server http:\/\/127\.0\.0\.1:\d+`/,
    );
    assert.ok(
      lonely.seen.every((r) => r.bearer !== TOKEN_A),
      "A's token never reached it",
    );
  } finally {
    await lonely.close();
  }
});

test("a redirect to another gateway does not carry the token along", async () => {
  const target = await gateway("t", { boards: ["elsewhere"] });
  const bouncer = await gateway("r", { redirectTo: target.url });
  try {
    saveCredential(
      bouncer.url,
      { token: TOKEN_A, token_id: "tr", login: "ada", agent: "ada" },
      env(),
    );
    const err = lines();
    await runBoard(
      ["list"],
      standIn({
        server: bouncer.url,
        token: TOKEN_A,
        workspace: "acme",
        root: home,
      }),
      { env: env(), stdout: standIn(lines()), stderr: standIn(err) },
    );
    assert.ok(
      target.seen.length > 0,
      "the redirect was followed, so the check below means something",
    );
    assert.ok(
      target.seen.every((r) => r.bearer === null),
      `the other origin saw ${JSON.stringify(target.seen.map((r) => r.bearer))}`,
    );
  } finally {
    saveCredential(bouncer.url, null, env());
    await bouncer.close();
    await target.close();
  }
});

// ---- the MCP server ---------------------------------------------------------------------------

/** One `tools/call` through the real MCP server: -> the result. */
async function callTool(
  client: object,
  name: string,
  args: Record<string, unknown>,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcp({
    client: standIn(client),
    version: "test",
    input,
    output,
    heartbeatMs: 3_600_000,
  });
  const replies = new Map();
  let buffer = "";
  output.on("data", (d) => {
    buffer += d;
    for (const line of buffer.split("\n").slice(0, -1)) {
      const m = JSON.parse(line);
      if (m.id !== undefined) replies.set(m.id, m);
    }
    buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
  });
  const ask = (
    id: number,
    method: string,
    params:
      | {
          protocolVersion: string;
          capabilities: object;
          clientInfo: { name: string; version: string };
        }
      | { name: string; arguments: Record<string, unknown> },
  ) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  ask(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  });
  ask(2, "tools/call", { name, arguments: args });
  for (let i = 0; i < 200 && !replies.has(2); i++)
    await new Promise((r) => setTimeout(r, 10));
  input.end();
  await done;
  return replies.get(2)?.result;
}

test("MCP: a board tool names its board's gateway, and acts there as an agent with that gateway's login", async () => {
  // This agent's own gateway is A, with an agent token. The person's saved login for B is a person's.
  const client = createClient(
    standIn({
      server: A.url,
      workspace: "acme",
      token: AGENT_B,
      agent: "ada.pod",
      root: home,
      role: "agent",
    }),
  );
  B.seen.length = 0;
  const refused = await callTool(client, "board_channels", {
    board: `ops@${B.url}`,
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /is a person, not an agent/);
  assert.ok(
    B.seen.every((r) => r.url === "/auth/whoami"),
    "no board call was made as a person",
  );

  // The login saved for B holds an agent's token: the call goes through, with that token and no other.
  saveCredential(
    B.url,
    { token: AGENT_B, token_id: "tg", login: "ada", agent: "ada.pod" },
    env(),
  );
  B.seen.length = 0;
  A.seen.length = 0;
  const ok = await callTool(client, "board_channels", {
    board: `ops@${B.url}`,
  });
  assert.equal(ok.isError, undefined, JSON.stringify(ok));
  assert.deepEqual(ok.structuredContent.channels, [{ path: "b-dev" }]);
  assert.ok(
    B.seen.some((r) => r.url === "/b/ops/channels"),
    JSON.stringify(B.seen),
  );
  assert.ok(B.seen.every((r) => r.bearer === AGENT_B));
  assert.ok(
    A.seen.every((r) => r.url !== "/b/ops/channels"),
    "A was not asked for B's board",
  );
  saveCredential(
    B.url,
    { token: TOKEN_B, token_id: "tb", login: "ada", agent: "ada" },
    env(),
  );
});

test("MCP: a tool with no board is this server's board as it always was", async () => {
  const client = createClient(
    standIn({
      server: A.url,
      workspace: "acme",
      token: AGENT_B,
      agent: "ada.pod",
      root: home,
    }),
  );
  A.seen.length = 0;
  const r = await callTool(client, "board_channels", {});
  assert.equal(r.isError, undefined, JSON.stringify(r));
  assert.ok(A.seen.some((s) => s.url === "/b/acme/channels"));
});

test("board list --gateway: this gateway's boards and its peers', a peer that did not answer said with its reason and never a failure", async () => {
  const answers: Record<string, object | undefined> = {
    "/auth/gateways": {
      id: "alpha",
      gateways: [
        { id: "alpha", home: true },
        { id: "beta", home: false },
      ],
    },
    "/auth/summary": {
      at: 1,
      boards: [{ name: "acme", newest: "c9", mentions: 0, asks: 2 }],
    },
    "/auth/summary/peers": {
      at: 1,
      peers: [
        {
          peer: "beta",
          status: "ok",
          boards: [{ name: "ops", newest: "c4", mentions: 1, asks: 0 }],
        },
        {
          peer: "gamma",
          status: "stale",
          reason: "timeout",
          detail: "no answer in 3 s",
          age_s: 42,
          boards: [{ name: "lounge", newest: "c1", mentions: 0, asks: 0 }],
        },
        {
          peer: "delta",
          status: "unreachable",
          reason: "unreachable",
          detail: "could not connect",
          boards: [],
        },
      ],
    },
  };
  const seen: { url: string | undefined; bearer: string | null }[] = [];
  const server = createServer((req, res) => {
    seen.push({
      url: req.url,
      bearer:
        /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null,
    });
    const body = answers[req.url!];
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(
      JSON.stringify(body ?? { error: { code: "not_found", message: "no" } }),
    );
  });
  const { url } = await listen(server);
  try {
    const out = lines();
    const err = lines();
    const code = await runBoard(
      ["list", "--gateway"],
      standIn({
        server: url,
        token: TOKEN_A,
        workspace: "acme",
        root: home,
        agent: "ada",
      }),
      { env: env(), stdout: standIn(out), stderr: standIn(err) },
    );
    assert.equal(code, 0, err.text());
    assert.deepEqual(out.json(), [
      { gateway: "alpha", name: "acme", newest: "c9", mentions: 0, asks: 2 },
      { gateway: "beta", name: "ops", newest: "c4", mentions: 1, asks: 0 },
      {
        gateway: "gamma",
        name: "lounge",
        newest: "c1",
        mentions: 0,
        asks: 0,
        stale: true,
        age_s: 42,
      },
    ]);
    assert.match(
      err.text(),
      /gamma: not answering: timeout \(no answer in 3 s\), last answer 42 s ago/,
    );
    assert.match(
      err.text(),
      /delta: unreachable: unreachable \(could not connect\)/,
    );
    assert.ok(
      !/beta/.test(err.text()),
      "a peer that answered is not said on stderr",
    );
    assert.ok(
      seen.every((r) => r.bearer === TOKEN_A),
      "the one gateway's token, to the one gateway",
    );
    // A gateway that does not know the routes (an older one) is a failure of the command, said with what to do.
    answers["/auth/summary"] = undefined;
    const old = lines();
    assert.equal(
      await runBoard(
        ["list", "--gateway"],
        standIn({ server: url, token: TOKEN_A, workspace: "acme", root: home }),
        { env: env(), stdout: standIn(lines()), stderr: standIn(old) },
      ),
      1,
    );
    assert.match(old.text(), /^error:/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("MCP: a cancelled pod_run stops the engine it started (the engine then stops the run in the pod)", async () => {
  const client = createClient(
    standIn({
      server: A.url,
      workspace: "acme",
      token: AGENT_B,
      agent: "ada.pod",
      root: home,
    }),
  );
  // A stand-in engine: it says it started, then waits; on SIGTERM it notes the signal and exits.
  const fake = path.join(home, "fake-engine.mjs");
  const mark = path.join(home, "fake-engine.signal");
  writeFileSync(
    fake,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(mark)}, "SIGTERM"); process.exit(143); });
writeFileSync(${JSON.stringify(mark)}, "started");
setInterval(() => {}, 1000);
`,
  );
  const before = process.env.HQ_ORCHESTRATOR;
  process.env.HQ_ORCHESTRATOR = fake;
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    const done = runMcp({
      client,
      version: "test",
      input,
      output,
      heartbeatMs: 3_600_000,
    });
    const lines: string[] = [];
    output.on("data", (d) =>
      lines.push(...String(d).split("\n").filter(Boolean)),
    );
    const send = (m: object) =>
      input.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    send({
      id: 2,
      method: "tools/call",
      params: {
        name: "pod_run",
        arguments: {
          host: "h",
          user: "ada",
          command: ["sleep", "60"],
          dir: home,
        },
      },
    });
    for (let i = 0; i < 300 && readMark(mark) !== "started"; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(readMark(mark), "started");
    send({
      method: "notifications/cancelled",
      params: { requestId: 2, reason: "the person gave up" },
    });
    for (let i = 0; i < 300 && readMark(mark) !== "SIGTERM"; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(readMark(mark), "SIGTERM");
    input.end();
    await done;
    // A cancelled request is not answered.
    assert.ok(
      lines.every((l) => JSON.parse(l).id !== 2),
      lines.join("\n"),
    );
  } finally {
    if (before === undefined) delete process.env.HQ_ORCHESTRATOR;
    else process.env.HQ_ORCHESTRATOR = before;
  }
});

function readMark(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
