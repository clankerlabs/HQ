// The guards that keep an agent from using a person's token, as far as the code has them. Only the owner, in person, answers what their
// agent asks (docs/board.md), so what an agent runs as must be an agent:
//   - `hq agent run` (the runner that answers on the board) refuses to start under a person's
//     identity, before it has opened a session or written one message;
//   - `hq mcp` (the agent's tool server) refuses a person's token, always: it answers the protocol,
//     so the agent is told why, and runs no tool and reports no presence under it;
//   - every verb of the CLI, and the board CLI, refuses a person's token when what runs it is marked an
//     agent's tool (GATEWAY_ROLE=agent: the pod's wrapper and the runner's environment set it), and
//     `login` and `logout` are not an agent tool's at all.
// Left, because they are not properties of the code: the pod's wrapper hands the agent its own token in
// its environment instead of the egress proxy adding it at the boundary, and a workflow is not let in by
// a grant. docs/board.md says what holds.
import test, { after, before } from "node:test";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { standIn, tempDir } from "@clankerlabs/common/testing";
import { CLI, fakeGithub, testServer } from "./helpers.ts";
import { mcpClient } from "./mcp-harness.ts";
import type { TestServer } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

const runnerAs = (agent: string, ws: string) => {
  const root = tempDir("guard-");
  const client = createClient(
    standIn({
      server: srv.url,
      workspace: ws,
      agent,
      root,
      token: "",
    }),
  );
  return new AgentRunner({
    client,
    command: process.execPath,
    args: ["-e", ""],
    cwd: root,
    stateDir: root,
    podFile: null,
  });
};

test("the agent runner will not start as a person: the answers it posts are an agent's", async () => {
  const runner = runnerAs("alice", "guards1");
  await assert.rejects(() => runner.start(), /is a person, not an agent/);
  assert.equal(
    runner.actor,
    "",
    "it never learned an actor: it did not get as far as the board's /me",
  );
});

test("the agent runner starts as an agent of the same person: the refusal is about who it is, not the person", async () => {
  const made = await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "guards2" }),
  });
  assert.equal(made.status, 201);
  const runner = runnerAs("alice.pod", "guards2");
  try {
    await runner.start();
    assert.equal(runner.me, "alice.pod");
  } finally {
    runner.stopped = true;
    await runner.stop().catch(() => {});
  }
});

// ---- the CLI and the MCP server --------------------------------------------------------

// A person's and an agent's token on a server that signs in with GitHub.
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let signed: Awaited<ReturnType<typeof testServer>>;
const dirs: string[] = [];
async function mint(githubToken: string, agent?: string) {
  const r = await fetch(`${signed.url}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: githubToken, agent }),
  });
  assert.equal(r.status, 201);
  return (await r.text().then(JSON.parse)).token;
}
const mintAgent = async (personToken: string, name: string) => {
  const r = await fetch(`${signed.url}/auth/agent-token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${personToken}`,
    },
    body: JSON.stringify({ agent: name }),
  });
  assert.equal(r.status, 201);
  return (await r.text().then(JSON.parse)).token;
};

before(async () => {
  gh = await fakeGithub({
    users: { ghp_octo: { login: "octocat", id: 1001 } },
    orgs: { clankerlabs: ["octocat"] },
  });
  signed = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
});
after(async () => {
  await signed?.stop();
  signed?.cleanup();
  await gh?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// Asynchronous: the fake GitHub answers from this process, so a synchronous child would deadlock on it.
const run = (server: { url: string }, args: string[], env = {}) => {
  const root = tempDir("guard-cli-");
  dirs.push(root);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: root,
        env: {
          ...process.env,
          GATEWAY_CONFIG_DIR: path.join(root, "config"),
          GATEWAY_SERVER: server.url,
          GATEWAY_WORKSPACE: "guardcli",
          GATEWAY_ROOT: root,
          ...env,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 20000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    },
  );
};

test("the MCP server runs no tool under a person, by a token or by a name, and says why in each answer", async () => {
  const person = await mint("ghp_octo");
  // Run bare, and marked an agent's tool as the pod's wrapper marks it (GATEWAY_ROLE=agent): the server
  // answers the protocol and refuses each tool call the same way in both.
  for (const [server, base, who, role] of [
    [signed, { GATEWAY_TOKEN: person }, "octocat", ""],
    [srv, { GATEWAY_AGENT: "alice" }, "alice", ""],
    [signed, { GATEWAY_TOKEN: person }, "octocat", "agent"],
    [srv, { GATEWAY_AGENT: "alice" }, "alice", "agent"],
  ] as [TestServer, Record<string, string>, string, string][]) {
    const env: Record<string, string> = { ...base, GATEWAY_ROLE: role };
    const root = tempDir("guard-mcp-");
    dirs.push(root);
    const mcp = mcpClient({
      server: server.url,
      workspace: "guardmcp",
      agent: "",
      root,
      env: { GATEWAY_CONFIG_DIR: path.join(root, "config"), ...env },
    });
    try {
      // It answers the protocol: an agent whose tool server is simply absent is told nothing.
      assert.equal((await mcp.init()).result.serverInfo.name, "gateway");
      const tools = (await mcp.request("tools/list", {})).result.tools;
      assert.equal(tools.length, 22);
      // Every tool, the read-only ones too, with arguments that would otherwise run it.
      const args = {
        repo_add: { name: "x", url: "https://example.invalid/x.git" },
        repo_remove: { name: "x" },
        board_read: { channel: "dev" },
        board_search: { text: "x" },
        board_thread: { id: "1" },
        board_post: { channel: "dev", text: "as the owner" },
        board_reply: { re: "1", text: "as the owner" },
        board_task_create: { channel: "dev", text: "as the owner" },
        board_task_claim: { channel: "dev" },
        board_task_complete: { id: "1", epoch: 1, token: "t" },
        board_task_release: { id: "1", epoch: 1, token: "t" },
        review_open: { repo: "x", summary: "s" },
        review_revise: { id: "rv_0000000000000000", summary: "s" },
        pod_run: { host: "h", user: "u", command: ["true"] },
      };
      for (const t of tools) {
        const r = await mcp.call(
          t.name,
          args[t.name as keyof typeof args] ?? {},
        );
        assert.equal(r.isError, true, `${t.name} ran under a person`);
        assert.match(
          r.text,
          new RegExp(`${who} is a person, not an agent`),
          t.name,
        );
      }
      assert.match(mcp.stderr, new RegExp(`${who} is a person, not an agent`));
      // Nothing was done as that person: no presence, no repository, no event.
      const bearer: Record<string, string> = env.GATEWAY_TOKEN
        ? { authorization: `Bearer ${env.GATEWAY_TOKEN}` }
        : {};
      const state = await (
        await fetch(`${server.url}/w/guardmcp/`, {
          headers: bearer,
        })
      )
        .text()
        .then(JSON.parse);
      assert.deepEqual(state.agents, [], JSON.stringify(state));
      assert.deepEqual(state.repos, []);
      const log = await (
        await fetch(`${server.url}/w/guardmcp/events?since=0`, {
          headers: bearer,
        })
      )
        .text()
        .then(JSON.parse);
      assert.deepEqual(log.events, []);
    } finally {
      assert.equal(await mcp.close(), 0);
    }
  }
});

test("the MCP server starts under an agent's token and serves its tools", async () => {
  const person = await mint("ghp_octo");
  const agent = await mintAgent(person, "mcp");
  const child = spawn(process.execPath, [CLI, "mcp"], {
    env: {
      ...process.env,
      GATEWAY_SERVER: signed.url,
      GATEWAY_WORKSPACE: "guardcli",
      GATEWAY_TOKEN: agent,
      GATEWAY_CONFIG_DIR: tempDir("guard-cfg-"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      child.once("exit", (code) => reject(new Error(`it exited ${code}`)));
      child.stdout.once("data", (d) => resolve(String(d)));
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n",
      );
    });
    assert.deepEqual(JSON.parse(line), { jsonrpc: "2.0", id: 1, result: {} });
  } finally {
    child.kill();
  }
});

test("a CLI run as an agent's tool refuses a person's token on every verb that acts, and says who it is", async () => {
  const person = await mint("ghp_octo");
  const env = { GATEWAY_ROLE: "agent", GATEWAY_TOKEN: person };
  for (const args of [
    ["pod", "status"],
    ["pod", "status", "--json"],
    ["pod", "peers"],
    ["pod", "sync", "--once"],
    ["pod", "publish"],
    ["pod", "add", "x", "https://example.invalid/x.git"],
    ["pod", "remove", "x"],
    ["pod", "events"],
    ["pod", "leave"],
    ["hook", "list"],
    ["token", "list"],
    ["token", "create", "--name", "x"],
    ["token", "revoke", "1"],
    ["board", "list"],
    ["board", "read", "dev"],
    ["board", "create", "nope"],
    ["board", "review", "list"],
    ["board", "review", "open", "--repo", "x"],
  ]) {
    const r = await run(signed, args, env);
    assert.notEqual(r.code, 0, `${args.join(" ")} ran under a person's token`);
    assert.match(r.stderr, /octocat is a person, not an agent/, args.join(" "));
  }
  // What it may still do: say who it is and show its usage.
  assert.equal((await run(signed, ["whoami"], env)).code, 0);
  assert.equal((await run(signed, ["version"], env)).code, 0);
  assert.equal((await run(signed, ["help"], env)).code, 0);
});

test("a CLI run as an agent's tool works under an agent's token", async () => {
  const person = await mint("ghp_octo");
  const agent = await mintAgent(person, "tool");
  const env = { GATEWAY_ROLE: "agent", GATEWAY_TOKEN: agent };
  const r = await run(signed, ["pod", "status"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await run(signed, ["board", "list"], env)).code, 0);
});

test("the role is the environment's: no flag lifts it, and sign-in is not an agent tool's", async () => {
  const person = await mint("ghp_octo");
  const flag = await run(signed, ["pod", "status", "--role", ""], {
    GATEWAY_ROLE: "agent",
    GATEWAY_TOKEN: person,
  });
  assert.equal(flag.code, 2);
  assert.match(flag.stderr, /unknown option --role/);
  for (const verb of ["login", "logout"]) {
    const r = await run(signed, [verb], {
      GATEWAY_ROLE: "agent",
      GATEWAY_TOKEN: person,
    });
    assert.equal(r.code, 1, verb);
    assert.match(r.stderr, new RegExp(`hq ${verb} is a person's`));
  }
});

test("a person's token still works where nothing marks the CLI an agent's tool: a person at a shell", async () => {
  const person = await mint("ghp_octo");
  const r = await run(signed, ["pod", "status"], { GATEWAY_TOKEN: person });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    (await run(signed, ["token", "list"], { GATEWAY_TOKEN: person })).code,
    0,
  );
});

test("a person's login saved on the machine is refused too: the agent finds it where it was left", async () => {
  const root = tempDir("guard-saved-");
  dirs.push(root);
  const person = await mint("ghp_octo");
  const { saveCredential } = await import(
    "@clankerlabs/coordinator/client/credentials"
  );
  saveCredential(
    signed.url,
    { token: person, token_id: "x", login: "octocat", agent: "octocat" },
    { GATEWAY_CONFIG_DIR: path.join(root, "config") },
  );
  const r = await run(signed, ["pod", "status"], {
    GATEWAY_CONFIG_DIR: path.join(root, "config"),
    GATEWAY_ROLE: "agent",
    GATEWAY_TOKEN: "",
  });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /octocat is a person, not an agent/);
});
