// GitHub sign-in: the server against a fake GitHub, the identity rules on every
// route, and the CLI and MCP server signed in as a person and as an agent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import path from "node:path";
import { sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import {
  testServer,
  client,
  wsClient,
  fakeGithub,
  CLI,
  cliRunner,
} from "./helpers.ts";

const USERS = {
  ghp_octo: { login: "OctoCat", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
  ghp_stranger: { login: "stranger", id: 1003 },
};
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let srv: Awaited<ReturnType<typeof testServer>>;
let dir: string;
const WS = "auth-" + Date.now().toString(36);

/**
 * `cli` holds this process still for seconds, and the server hangs up on a connection that is idle for five: read that first, or
 * the next request is written to a closed one.
 */
const hangUps = () => sleep(10);
async function post(url: string, p: string, body: unknown, token?: string) {
  await hangUps();
  const r = await fetch(url + p, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.text().then(JSON.parse) };
}
async function get(url: string, p: string, token?: string) {
  await hangUps();
  const r = await fetch(url + p, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: r.status, data: await r.text().then(JSON.parse) };
}
const mint = async (githubToken: string, agent?: string) =>
  (await post(srv.url, "/auth/token", { github_token: githubToken, agent }))
    .data;

before(async () => {
  gh = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["OctoCat", "hubot"] },
  });
  // Through the CLI, as a host runs it. Every workspace call asks the workspace's board who may use it.
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
  dir = tempDir("cb-auth-");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("config and help describe GitHub sign-in", async () => {
  const cfg = await get(srv.url, "/auth/config");
  // A stranger is told what a client needs before it signs in, and nothing of the gate.
  assert.deepEqual(cfg.data, {
    mode: "github",
    github: {
      client_id: "Iv1.gateway-test",
      url: gh.url,
      scope: "read:org",
      device_flow: true,
      web_flow: false,
    },
  });
  assert.equal(cfg.status, 200);
  assert.ok(
    !JSON.stringify(cfg.data).includes("clankerlabs"),
    "no organisation name for a stranger",
  );
  assert.equal((await get(srv.url, "/")).data.auth, "github");
});

test("config tells a signed-in caller the gate, and a token that does not open is a stranger's", async () => {
  const person = await mint("ghp_octo");
  const cfg = await get(srv.url, "/auth/config", person.token);
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.data, {
    mode: "github",
    github: {
      client_id: "Iv1.gateway-test",
      url: gh.url,
      scope: "read:org",
      device_flow: true,
      web_flow: false,
    },
    org: "clankerlabs",
    repos: [],
    token_ttl_days: 30,
    workspace: null,
  });
  const forged = await get(srv.url, "/auth/config", "cbt_forged");
  assert.equal(forged.status, 200, "a bad token is not an error here");
  assert.ok(
    !("org" in forged.data) &&
      !("repos" in forged.data) &&
      !("workspace" in forged.data) &&
      !("token_ttl_days" in forged.data),
  );
  const res = await fetch(`${srv.url}/auth/config`, {
    headers: { authorization: `Bearer ${person.token}` },
  });
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("a stranger is told the server's name and mode, not its routes; a signed-in caller is", async () => {
  for (const p of ["/", "/help", "/nope"]) {
    const r = await get(srv.url, p);
    assert.ok(!("routes" in r.data), `${p}: no route list for a stranger`);
  }
  assert.deepEqual((await get(srv.url, "/")).data, {
    name: "gateway",
    auth: "github",
  });
  const person = await mint("ghp_octo");
  assert.ok((await get(srv.url, "/", person.token)).data.routes.length > 10);
  assert.ok(
    (await get(srv.url, "/help", person.token)).data.routes.length > 10,
  );
  assert.ok(
    (await get(srv.url, "/nope", person.token)).data.routes.length > 10,
  );
  assert.equal(
    await fetch(`${srv.url}/healthz`).then((r) => r.text()),
    "ok\n",
    "health is one word",
  );
});

test("GATEWAY_DEVICE_FLOW=false turns the device flow off: the config says so and both endpoints refuse", async () => {
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
      GATEWAY_DEVICE_FLOW: "false",
    },
  });
  try {
    assert.equal(
      (await get(s.url, "/auth/config")).data.github.device_flow,
      false,
    );
    const start = await post(s.url, "/auth/device", {});
    assert.equal(start.status, 501);
    assert.equal(start.data.code, "device_flow_off");
    assert.equal(
      (await post(s.url, "/auth/device/token", { device_code: "dc" })).data
        .code,
      "device_flow_off",
    );
    // The token exchange for a GitHub token the person already holds is not the device flow.
    assert.equal(
      (await post(s.url, "/auth/token", { github_token: "ghp_octo" })).status,
      201,
    );
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("exchanging a GitHub token: invalid, outside the org, a person, an agent", async () => {
  let r = await post(srv.url, "/auth/token", { github_token: "ghp_nope" });
  assert.equal(r.status, 401);
  assert.equal(r.data.code, "github_token_invalid");
  r = await post(srv.url, "/auth/token", {});
  assert.equal(r.data.code, "bad_request");
  r = await post(srv.url, "/auth/token", { github_token: "ghp_stranger" });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "not_in_org");
  r = await post(srv.url, "/auth/token", {
    github_token: "ghp_octo",
    agent: "bad.label",
  });
  assert.equal(r.data.code, "bad_agent");
  r = await post(srv.url, "/auth/token", { github_token: "ghp_octo" });
  assert.equal(r.status, 201);
  assert.equal(r.data.login, "octocat", "logins are lowercased");
  assert.equal(r.data.agent, "octocat");
  assert.equal(r.data.github_id, 1001);
  assert.match(r.data.token, /^cbt_[A-Za-z0-9_-]{43}$/);
  assert.match(r.data.id, /^t[0-9a-f]{12}$/);
  r = await post(srv.url, "/auth/token", {
    github_token: "ghp_octo",
    agent: "claude-1",
  });
  assert.equal(r.data.agent, "octocat.claude-1");
  assert.ok(
    gh.calls.some((c) => c.url === "/user/memberships/orgs/clankerlabs"),
    "the org gate asked GitHub",
  );
});

test("a user allowlist refuses logins not on it", async () => {
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_USERS: "hubot, someone",
    },
  });
  try {
    assert.equal(
      (await post(s.url, "/auth/token", { github_token: "ghp_octo" })).data
        .code,
      "not_allowed",
    );
    assert.equal(
      (await post(s.url, "/auth/token", { github_token: "ghp_hubot" })).status,
      201,
    );
    assert.equal(
      (await get(s.url, "/auth/config")).data.github.device_flow,
      false,
      "no client id, no device flow",
    );
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("whoami, agent tokens, listing and revoking", async () => {
  const person = await mint("ghp_octo");
  assert.equal((await get(srv.url, "/auth/whoami")).status, 401);
  assert.equal((await get(srv.url, "/auth/whoami", "cbt_forged")).status, 401);
  let r = await get(srv.url, "/auth/whoami", person.token);
  assert.deepEqual(r.data, {
    login: "octocat",
    github_id: 1001,
    agent: "octocat",
    token_id: person.id,
  });
  r = await post(
    srv.url,
    "/auth/agent-token",
    { agent: "builder", ttl_days: 7 },
    person.token,
  );
  assert.equal(r.status, 201);
  assert.equal(r.data.agent, "octocat.builder");
  assert.ok(
    r.data.expires_at - Date.now() <= 7 * 864e5 &&
      r.data.expires_at - Date.now() > 6 * 864e5,
  );
  const agent = r.data;
  assert.equal(
    (await post(srv.url, "/auth/agent-token", { agent: "x" }, agent.token)).data
      .code,
    "person_only",
    "agents cannot mint tokens",
  );
  assert.equal(
    (await post(srv.url, "/auth/agent-token", { agent: "a.b" }, person.token))
      .data.code,
    "bad_agent",
  );
  const mine = (await get(srv.url, "/auth/tokens", person.token)).data;
  assert.ok(
    mine.some(
      (t: { id: unknown; agent: string }) =>
        t.id === agent.id && t.agent === "octocat.builder",
    ),
  );
  assert.ok(
    mine.every((t: object) => !("token" in t) && !("hash" in t)),
    "listing never returns secrets",
  );
  const hubot = await mint("ghp_hubot");
  const del = (id: string, token: string) =>
    fetch(`${srv.url}/auth/tokens/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
  assert.equal(
    (await del(agent.id, hubot.token)).status,
    404,
    "cannot revoke another person's token",
  );
  assert.equal((await del(agent.id, person.token)).status, 200);
  assert.equal(
    (await get(srv.url, "/auth/whoami", agent.token)).status,
    401,
    "revoked at once",
  );
  assert.equal((await get(srv.url, "/auth/whoami", person.token)).status, 200);
});

test("DELETE /auth/tokens ends every agent token of the person at once, and only theirs", async () => {
  const person = await mint("ghp_octo");
  const second = await mint("ghp_octo"); // the person signed in on another computer
  const hubot = await mint("ghp_hubot");
  const mk = async (token: string, agent: string) =>
    (await post(srv.url, "/auth/agent-token", { agent }, token)).data;
  const [a, b] = [await mk(person.token, "one"), await mk(person.token, "two")];
  const theirs = await mk(hubot.token, "one");
  const del = (token?: string) =>
    fetch(`${srv.url}/auth/tokens`, {
      method: "DELETE",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  const who = async (token: string) =>
    (await get(srv.url, "/auth/whoami", token)).status;

  assert.equal((await del()).status, 401, "a token is needed");
  const refused = await del(a.token);
  assert.equal(
    refused.status,
    403,
    "an agent's own token cannot end the others",
  );
  assert.equal((await refused.text().then(JSON.parse)).code, "person_only");
  assert.equal(await who(a.token), 200, "a refused call revokes nothing");
  assert.equal(await who(b.token), 200);

  // Earlier tests of this file left agent tokens of the same person: the count is of every one of them.
  const live = (await get(srv.url, "/auth/tokens", person.token)).data.filter(
    (t: { agent: string }) => t.agent !== "octocat",
  );
  assert.ok(
    live.length >= 2 &&
      [a, b].every((t) => live.some((l: { id: unknown }) => l.id === t.id)),
  );
  const r = await del(person.token);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.text().then(JSON.parse), {
    ok: true,
    revoked: live.length,
  });
  assert.deepEqual(
    (await get(srv.url, "/auth/tokens", person.token)).data.filter(
      (t: { agent: string }) => t.agent !== "octocat",
    ),
    [],
  );
  assert.equal(await who(a.token), 401, "revoked at once");
  assert.equal(await who(b.token), 401, "revoked at once");
  assert.equal(await who(person.token), 200, "the person stays signed in");
  assert.equal(
    await who(second.token),
    200,
    "so does another sign-in of theirs",
  );
  assert.equal(
    await who(theirs.token),
    200,
    "another person's agent is untouched",
  );
  assert.deepEqual(
    await (await del(person.token)).text().then(JSON.parse),
    { ok: true, revoked: 0 },
    "nothing left to end",
  );

  assert.match(
    srv.log,
    /"auth":"tokens.revoke_all","login":"octocat","revoked":\d+/,
    "the audit line says who and how many",
  );
  assert.doesNotMatch(srv.log, new RegExp(a.token), "no token in the log");
});

test("workspace routes need a token and act only as the token's agent", async () => {
  const octo = await mint("ghp_octo", "claude");
  const hubot = await mint("ghp_hubot");
  const as = client(srv.url, WS, { token: octo.token });
  const hb = client(srv.url, WS, { token: hubot.token });
  const anon = client(srv.url, WS);
  assert.equal((await anon("GET", "/")).status, 401);
  assert.equal(
    (await anon("GET", "/", undefined, { bearer: "cbt_nope" })).status,
    401,
  );
  assert.equal(
    (await fetch(`${srv.url}/healthz`)).status,
    200,
    "health needs no token",
  );

  const refused = async (r: { status: number; data: Json }) => {
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert.equal(r.data.code, "not_you");
  };
  await refused(await as("POST", "/agents/hubot/heartbeat", {}));
  assert.equal(
    (await as("POST", "/agents/octocat.claude/heartbeat", {})).status,
    200,
  );
  // The list is a person's to change, never an agent's token's (test/repo-manifest.test.ts).
  assert.equal(
    (await as("PUT", "/repos/api", { url: "https://example.com/u.git" })).data
      .code,
    "person_only",
  );
  await client(srv.url, WS, { token: (await mint("ghp_octo")).token })(
    "PUT",
    "/repos/api",
    { url: "https://example.com/u.git" },
  );
  await refused(
    await as("POST", "/repos/api/head", {
      sha: "a".repeat(40),
      agent: "hubot",
    }),
  );
  const r = await as("POST", "/repos/api/head", { sha: "a".repeat(40) });
  assert.equal(
    r.data.head_by,
    "octocat.claude",
    "the head is credited to the token's agent",
  );
  // What an agent reports is its own to write: another person's token is refused.
  for (const r2 of [
    await hb("POST", "/agents/octocat.claude/activity", {
      kind: "run.started",
    }),
  ]) {
    assert.equal(r2.status, 403, JSON.stringify(r2.data));
    assert.equal(r2.data.code, "not_yours");
  }
  const peers = (await hb("GET", "/peers?agent=whoever")).data.peers.map(
    (p: { agent: unknown }) => p.agent,
  );
  assert.ok(
    peers.includes("octocat.claude") && !peers.includes("hubot"),
    "peers excludes the caller, whatever it names",
  );

  // A person may remove their own agents, not anyone else's.
  await hb("POST", "/agents/hubot/heartbeat", {});
  const octoPerson = client(srv.url, WS, {
    token: (await mint("ghp_octo")).token,
  });
  await refused(await octoPerson("DELETE", "/agents/hubot"));
  assert.equal(
    (await octoPerson("DELETE", "/agents/octocat.claude")).status,
    200,
  );

  // The principal header is the Worker's; a client that sends one is ignored.
  const forged = await fetch(`${srv.url}/w/${WS}/repos/api/head`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${hubot.token}`,
      "x-gateway-principal": JSON.stringify({
        login: "octocat",
        agent: "octocat",
      }),
    },
    body: JSON.stringify({ sha: "b".repeat(40), agent: "octocat" }),
  });
  assert.equal(forged.status, 403);
  assert.equal((await forged.text().then(JSON.parse)).code, "not_you");
});

test("websockets: a token binds the socket to its agent", async () => {
  const octo = await mint("ghp_octo", "watcher");
  const hubot = await mint("ghp_hubot");
  const refusedSock = wsClient(srv.url, WS, {
    agent: "hubot",
    token: octo.token,
  });
  await assert.rejects(
    refusedSock.opened,
    "naming another agent refuses the upgrade",
  );
  const noToken = wsClient(srv.url, WS, { agent: "octocat.watcher" });
  await assert.rejects(noToken.opened, "no token refuses the upgrade");
  const w = wsClient(srv.url, WS, { token: octo.token });
  await w.opened;
  await w.next((f) => f.kind === "hello");
  w.send({ type: "hello", agent: "hubot" });
  const e = await w.next((f) => f.kind === "error" && f.code === "not_you");
  assert.match(e.error, /acts as octocat\.watcher, not hubot/);
  w.send({ type: "hello", agent: "octocat.watcher" });
  await w.next((f) => f.kind === "ack" && f.agent === "octocat.watcher");
  // What happens in the workspace reaches the socket, credited to whoever did it.
  await post(
    srv.url,
    `/w/${WS}/repos/api/head`,
    { sha: "c".repeat(40) },
    hubot.token,
  );
  const m = await w.next(
    (f) =>
      f.kind === "event" &&
      f.event.type === "head" &&
      f.event.data.sha === "c".repeat(40),
  );
  assert.equal(m.event.data.agent, "hubot");
  w.close();
});

test("the GitHub token is never stored", async () => {
  await mint("ghp_octo");
  const objects = path.join(srv.dataDir, "objects");
  const files: string[] = [];
  const walk = (d: string) =>
    readdirSync(d).forEach((f) =>
      statSync(path.join(d, f)).isDirectory()
        ? walk(path.join(d, f))
        : files.push(path.join(d, f)),
    );
  walk(objects);
  assert.ok(
    files.some((f) => f.includes("clankbase-auth")),
    "the token store is on disk",
  );
  for (const f of files) {
    const bytes = readFileSync(f).toString("latin1");
    assert.ok(
      !bytes.includes("ghp_octo") && !bytes.includes("ghp_hubot"),
      `${f} holds a GitHub token`,
    );
  }
});

// ---- the CLI and MCP server, signed in ------------------------------------------

function cli(
  args: string[],
  { env = {}, input }: { env?: Record<string, string>; input?: string } = {},
) {
  return cliRunner({ url: srv.url, ws: WS })("", dir, args, {
    env: { GATEWAY_CONFIG_DIR: path.join(dir, "config"), ...env },
    input,
  });
}

test("hq login with GitHub's device flow, whoami, status, logout", async () => {
  const child = spawn(
    process.execPath,
    [CLI, "login", "--github-host", gh.url],
    {
      cwd: dir,
      env: {
        ...process.env,
        GATEWAY_SERVER: srv.url,
        GATEWAY_CONFIG_DIR: path.join(dir, "config"),
      },
    },
  );
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  const lines = createInterface({ input: child.stderr });
  const code = await new Promise<RegExpMatchArray>((resolve) =>
    lines.on("line", (l) => {
      const m = l.match(/open (\S+) and enter the code (\S+)/);
      if (m) resolve(m);
    }),
  );
  assert.equal(code[1], `${gh.url}/login/device`);
  const device = [...gh.devices.values()].find((d) => d.user_code === code[2]);
  assert.equal(device!.client_id, "Iv1.gateway-test");
  assert.equal(device!.scope, "read:org");
  await sleep(200); // a few authorization_pending polls first
  gh.approve(code[2], "ghp_octo");
  assert.equal(await new Promise((r) => child.once("exit", r)), 0);
  assert.deepEqual(Object.keys(JSON.parse(stdout)), [
    "login",
    "agent",
    "expires_at",
  ]);
  const credFile = path.join(dir, "config", "credentials.json");
  assert.equal(
    statSync(credFile).mode & 0o777,
    0o600,
    "credentials are private",
  );
  const saved = JSON.parse(readFileSync(credFile, "utf8")).servers[srv.url];
  assert.equal(saved.login, "octocat");
  assert.match(saved.token, /^cbt_/);
  assert.ok(
    !readFileSync(credFile, "utf8").includes("ghp_octo"),
    "the GitHub token is not saved",
  );

  let r = cli(["whoami"]);
  assert.equal(r.json.agent, "octocat");
  r = cli(["pod", "status"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^# workspace auth-/);
  r = cli(["logout"]);
  assert.deepEqual(r.json, { ok: true, signed_in: false });
  assert.equal(
    (await get(srv.url, "/auth/whoami", saved.token)).status,
    401,
    "logout revoked the token",
  );
  r = cli(["pod", "status"]);
  assert.equal(r.code, 1, "signed out: refused");
  assert.match(r.stderr, /GET \/summary -> 401/);
});

test("a denied device code fails the login", async () => {
  const child = spawn(
    process.execPath,
    [CLI, "login", "--github-host", gh.url],
    {
      cwd: dir,
      env: {
        ...process.env,
        GATEWAY_SERVER: srv.url,
        GATEWAY_CONFIG_DIR: path.join(dir, "config"),
      },
    },
  );
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  await waitFor(() => /enter the code (\S+)/.test(err), {
    what: "the device code",
  });
  gh.deny(err.match(/enter the code (\S+)/)![1]!);
  assert.equal(await new Promise((r) => child.once("exit", r)), 1);
  assert.match(err, /sign-in was cancelled on GitHub/);
  // Signed out again: the next login goes through, and the later tests rely on it.
  const again = spawn(
    process.execPath,
    [CLI, "login", "--github-host", gh.url],
    {
      cwd: dir,
      env: {
        ...process.env,
        GATEWAY_SERVER: srv.url,
        GATEWAY_CONFIG_DIR: path.join(dir, "config"),
      },
    },
  );
  let err2 = "";
  again.stderr.on("data", (d) => (err2 += d));
  await waitFor(() => /enter the code (\S+)/.test(err2), {
    what: "the device code",
  });
  gh.approve(err2.match(/enter the code (\S+)/)![1]!, "ghp_octo");
  assert.equal(await new Promise((r) => again.once("exit", r)), 0);
});

test("an agent token from `hq token create` identifies the agent everywhere", async () => {
  let r = cli(["token", "create", "--name", "ci-bot", "--ttl-days", "3"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.agent, "octocat.ci-bot");
  const agentToken = r.json.token;
  const env = {
    GATEWAY_TOKEN: agentToken,
    GATEWAY_CONFIG_DIR: path.join(dir, "no-config"),
  };
  r = cli(["whoami"], { env });
  assert.equal(r.json.agent, "octocat.ci-bot");
  const bot = client(srv.url, WS, { token: agentToken });
  assert.equal(
    (await bot("POST", "/agents/octocat.ci-bot/heartbeat", {})).status,
    200,
  );
  assert.equal(
    (await bot("POST", "/agents/hubot/heartbeat", {})).data.code,
    "not_you",
  );
  r = cli(["pod", "leave"], { env: { ...env, GATEWAY_AGENT: "hubot" } });
  assert.equal(r.code, 1);
  assert.equal(
    JSON.parse(r.stderr).code,
    "not_you",
    "an explicit agent that is not the token's is refused",
  );
  assert.equal(cli(["pod", "leave"], { env }).json.ok, true);
  r = cli(["token", "list"]);
  assert.ok(r.jsonLines().some((t) => t.agent === "octocat.ci-bot"));
  const id = r.jsonLines().find((t) => t.agent === "octocat.ci-bot").id;
  assert.deepEqual(cli(["token", "revoke", id]).json, { ok: true });
  assert.equal(
    cli(["whoami"], { env }).code,
    1,
    "a revoked agent token stops working",
  );
});

test("`hq token revoke --all --yes` ends every agent token; an agent's tool refuses it", async () => {
  const mk = (name: string) => cli(["token", "create", "--name", name]).json;
  const [one, two] = [mk("sweep-1"), mk("sweep-2")];
  const agentEnv = (t: { token: string }) => ({
    GATEWAY_TOKEN: t.token,
    GATEWAY_ROLE: "agent",
    GATEWAY_CONFIG_DIR: path.join(dir, "no-config"),
  });
  let r = cli(["token", "revoke", "--all"]);
  assert.equal(r.code, 2, "without --yes nothing is called");
  assert.equal(
    cli(["whoami"], { env: agentEnv(one) }).code,
    0,
    "and nothing was revoked",
  );
  r = cli(["token", "revoke", "--all", "--yes"], { env: agentEnv(one) });
  assert.equal(r.code, 1, "an agent's tool refuses");
  assert.match(r.stderr, /a person's/);
  assert.equal(
    cli(["whoami"], { env: agentEnv(two) }).code,
    0,
    "and revoked nothing",
  );
  r = cli(["token", "revoke", "--all", "--yes"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.ok(r.json.revoked >= 2);
  assert.equal(cli(["whoami"], { env: agentEnv(one) }).code, 1);
  assert.equal(cli(["whoami"], { env: agentEnv(two) }).code, 1);
  assert.equal(cli(["whoami"]).code, 0, "the person's own sign-in stays");
});

test("the MCP server takes its identity from the token", async () => {
  const t = (
    await post(
      srv.url,
      "/auth/agent-token",
      { agent: "mcp" },
      (await mint("ghp_octo")).token,
    )
  ).data;
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd: dir,
    env: {
      ...process.env,
      GATEWAY_SERVER: srv.url,
      GATEWAY_WORKSPACE: WS,
      GATEWAY_TOKEN: t.token,
      GATEWAY_ROOT: dir,
      GATEWAY_CONFIG_DIR: path.join(dir, "no-config"),
    },
  });
  const replies = new Map();
  createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    replies.set(m.id, m);
  });
  let id = 0;
  const call = async (name: string, args = {}) => {
    const n = ++id;
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: n,
        method: "tools/call",
        params: { name, arguments: args },
      }) + "\n",
    );
    const r = await waitFor(() => replies.get(n), { what: `reply ${n}` });
    return {
      isError: !!r.result.isError,
      json: JSON.parse(r.result.content[0].text),
    };
  };
  const hubot = client(srv.url, WS, { token: (await mint("ghp_hubot")).token });
  await waitFor(
    async () =>
      (await hubot("GET", "/agents")).data.some(
        (a: { id: string; info: { client: string } }) =>
          a.id === "octocat.mcp" && a.info.client === "gateway-mcp",
      ),
    { what: "the MCP heartbeat" },
  );
  // On the board too: what the MCP session posts is its agent's, a profile of its owner.
  const boardName = WS.toLowerCase();
  const octoPerson = (await mint("ghp_octo")).token;
  const made = await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${octoPerson}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: boardName }),
  });
  assert.ok(made.status === 201 || made.status === 200);
  const r = await call("board_post", {
    channel: "dev",
    text: "hello from mcp",
  });
  assert.equal(r.isError, false, JSON.stringify(r.json));
  assert.equal(r.json.message.by.actor, "gateway:user:octocat+mcp");
  const gone = await new Promise<Json>((res) => {
    const n = ++id;
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: n,
        method: "tools/call",
        params: { name: "claim", arguments: {} },
      }) + "\n",
    );
    waitFor(() => replies.get(n), { what: "the refusal" }).then(res);
  });
  assert.equal(
    gone.error.code,
    -32602,
    "the tools the board replaced are not there",
  );
  child.stdin.end();
  assert.equal(await new Promise((res) => child.once("exit", res)), 0);
});

test("on an open server, login has nothing to do", async () => {
  const s = await testServer();
  try {
    const r = cliRunner({ url: s.url, ws: "x" })("", dir, ["login"], {
      env: { GATEWAY_CONFIG_DIR: path.join(dir, "open-config") },
    });
    assert.equal(r.code, 0);
    assert.deepEqual(r.json, { mode: "open" });
    assert.equal((await get(s.url, "/auth/whoami")).data.code, "auth_disabled");
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("the server runs the device flow for a browser: pending, approved, the GitHub token never returned; logout revokes", async () => {
  const start = await post(srv.url, "/auth/device", {});
  assert.equal(start.status, 200);
  assert.match(start.data.user_code, /^CODE-/);
  assert.equal(start.data.verification_uri, `${gh.url}/login/device`);
  assert.ok(start.data.device_code);
  let r = await post(srv.url, "/auth/device/token", {
    device_code: start.data.device_code,
    agent: "app",
  });
  assert.equal(r.status, 202);
  assert.equal(r.data.pending, true);
  gh.approve(start.data.user_code, "ghp_octo");
  r = await post(srv.url, "/auth/device/token", {
    device_code: start.data.device_code,
    agent: "app",
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.agent, "octocat.app");
  assert.match(r.data.token, /^cbt_/);
  assert.ok(
    !JSON.stringify(r.data).includes("ghp_octo"),
    "the GitHub token stays on the server",
  );
  const token = r.data.token;
  assert.equal(
    (await get(srv.url, "/auth/whoami", token)).data.agent,
    "octocat.app",
  );
  assert.equal((await post(srv.url, "/auth/logout", {}, token)).status, 200);
  assert.equal(
    (await get(srv.url, "/auth/whoami", token)).status,
    401,
    "the token is revoked",
  );

  // A stranger outside the org is refused at the exchange; a denied code fails.
  const s2 = await post(srv.url, "/auth/device", {});
  gh.approve(s2.data.user_code, "ghp_stranger");
  assert.equal(
    (
      await post(srv.url, "/auth/device/token", {
        device_code: s2.data.device_code,
      })
    ).status,
    403,
  );
  const s3 = await post(srv.url, "/auth/device", {});
  gh.deny(s3.data.user_code);
  const denied = await post(srv.url, "/auth/device/token", {
    device_code: s3.data.device_code,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.code, "denied");
  assert.equal((await post(srv.url, "/auth/device/token", {})).status, 400);
});

test("no org gate: sign-in asks GitHub for NO scope (read:org only serves the optional org gate)", async () => {
  const gh2 = await fakeGithub({ users: USERS, orgs: {} });
  const srv2 = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh2.url,
      GATEWAY_GITHUB_URL: gh2.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
  try {
    const cfg = await get(srv2.url, "/auth/config");
    assert.equal(cfg.data.github.scope, "");
    const dev = await post(srv2.url, "/auth/device", {});
    assert.equal(dev.status, 200);
    const asked = [...gh2.devices.values()].find(
      (d) => d.user_code === dev.data.user_code,
    );
    assert.ok(!asked!.scope, `GitHub was asked for scope '${asked!.scope}'`);
  } finally {
    await srv2.stop();
    srv2.cleanup();
    await gh2.close();
  }
});

test("the redirect (web) flow: Better Auth runs it, the gates admit at its boundary, and its short session is exchanged ONCE for a gateway token", async () => {
  const gh2 = await fakeGithub({ users: USERS, orgs: {} });
  const APP = "https://app.clanker.test";
  const env = {
    GATEWAY_GITHUB_API: gh2.url,
    GATEWAY_GITHUB_URL: gh2.url,
    GATEWAY_GITHUB_USERS: "octocat",
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
    GATEWAY_APP_ORIGIN: APP,
  };
  const BROKER = "a-broker-secret-of-at-least-32-characters!";
  const on = await testServer({
    github: env,
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: gh2.webSecret,
      GATEWAY_BROKER_SECRET: BROKER,
    },
  });
  const noSecret = await testServer({
    github: env,
    secrets: { GATEWAY_GITHUB_CLIENT_SECRET: gh2.webSecret },
  });
  const off = await testServer({ github: env });
  const jarOf = (res: Response, jar: Map<string, string>) => {
    for (const c of res.headers.getSetCookie()) {
      const [name, ...v] = c.split(";")[0]!.split("=");
      jar.set(name!, v.join("="));
    }
  };
  const header = (jar: Map<string, string>) =>
    [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  // The browser's three steps, as the app's backend runs them.
  const start = async (server: { url: unknown }, jar = new Map()) => {
    const r = await fetch(`${server.url}/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({
        provider: "github",
        callbackURL: "/auth/finish?next=%2F",
        errorCallbackURL: "/login",
        disableRedirect: true,
      }),
    });
    jarOf(r, jar);
    return { res: r, jar, body: r.ok ? await r.text().then(JSON.parse) : null };
  };
  const callback = (
    server: { url: unknown },
    jar: Map<string, string>,
    params: Record<string, string>,
  ) =>
    fetch(`${server.url}/auth/callback/github?${new URLSearchParams(params)}`, {
      redirect: "manual",
      headers: { cookie: header(jar) },
    });
  const bridge = (
    server: { url: unknown },
    jar: Map<string, string>,
    body = {},
  ) =>
    fetch(`${server.url}/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: header(jar) },
      body: JSON.stringify(body),
    });
  try {
    // The config says the flow is on only with the client secret AND the broker secret; it carries neither.
    const cfg = await get(on.url, "/auth/config");
    assert.equal(cfg.data.github.web_flow, true);
    assert.ok(
      !JSON.stringify(cfg.data).includes(gh2.webSecret) &&
        !JSON.stringify(cfg.data).includes(BROKER),
    );
    assert.equal(
      (await get(noSecret.url, "/auth/config")).data.github.web_flow,
      false,
    );
    assert.equal(
      (await get(off.url, "/auth/config")).data.github.web_flow,
      false,
    );
    const capnp = readFileSync(path.join(on.dataDir, "workerd.capnp"), "utf8");
    assert.ok(
      !capnp.includes(gh2.webSecret) && !capnp.includes(BROKER),
      "the secrets are fromEnvironment bindings, never rendered",
    );

    // Start: GitHub's authorize URL with the app's registered callback, and a state cookie.
    const s1 = await start(on);
    assert.equal(s1.res.status, 200);
    const authorize = new URL(s1.body.url);
    assert.equal(
      authorize.origin + authorize.pathname,
      `${gh2.url}/login/oauth/authorize`,
    );
    assert.equal(authorize.searchParams.get("client_id"), "Iv1.gateway-test");
    assert.equal(
      authorize.searchParams.get("redirect_uri"),
      `${APP}/auth/callback/github`,
    );
    assert.equal(
      authorize.searchParams.get("scope") || "",
      "",
      "identity asks GitHub for no scope",
    );
    assert.ok(s1.jar.size > 0);
    // Every other path of Better Auth is out of reach.
    for (const p of [
      "/auth/get-session",
      "/auth/sign-out",
      "/auth/sign-in/oauth2",
      "/auth/oauth2/callback/github",
      "/auth/sign-in/email",
      "/auth/list-sessions",
    ]) {
      const r = await fetch(`${on.url}${p}`, {
        method:
          p === "/auth/get-session" || p === "/auth/list-sessions"
            ? "GET"
            : "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          cookie: header(s1.jar),
        },
        body:
          p === "/auth/get-session" || p === "/auth/list-sessions"
            ? undefined
            : "{}",
      });
      assert.ok(
        r.status === 401 || r.status === 404,
        `${p} is not reachable (${r.status})`,
      );
    }

    // The callback: the code is exchanged with the client secret and the redirect URI the OAuth app has.
    const code = gh2.issueCode("ghp_octo");
    const state = authorize.searchParams.get("state")!;
    const back = await callback(on, s1.jar, { code, state });
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("location"), "/auth/finish?next=%2F");
    assert.deepEqual(gh2.webExchanges.at(-1), {
      client_id: "Iv1.gateway-test",
      client_secret: gh2.webSecret,
      code,
      redirect_uri: `${APP}/auth/callback/github`,
    });
    jarOf(back, s1.jar);

    // The bridge: Better Auth's session in, one gateway token out -- and only one.
    const ok = await bridge(on, s1.jar);
    assert.equal(ok.status, 201);
    const minted = await ok.text().then(JSON.parse);
    assert.equal(minted.login, "octocat");
    assert.equal(minted.agent, "octocat");
    assert.match(minted.token, /^cbt_/);
    assert.equal(
      (await get(on.url, "/auth/whoami", minted.token)).data.login,
      "octocat",
    );
    assert.equal(
      (await bridge(on, s1.jar)).status,
      401,
      "the session is spent by its one exchange",
    );
    // The GitHub token is not kept: the Auth object's own database holds no token and no session.
    const { DatabaseSync } = await import("node:sqlite");
    const dbs: string[] = [];
    const find = (d: string) =>
      readdirSync(d).forEach((f) =>
        statSync(path.join(d, f)).isDirectory()
          ? find(path.join(d, f))
          : f.endsWith(".sqlite") && dbs.push(path.join(d, f)),
      );
    find(path.join(on.dataDir, "objects"));
    let held = 0;
    let seen = 0;
    for (const f of dbs) {
      const db = new DatabaseSync(f, { readOnly: true });
      try {
        if (
          !db
            .prepare("SELECT 1 FROM sqlite_master WHERE name = 'account'")
            .get()
        )
          continue;
        seen += 1;
        held += db
          .prepare(
            'SELECT COUNT(*) AS n FROM "account" WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL',
          )
          .get()!.n as number;
        held += db.prepare('SELECT COUNT(*) AS n FROM "session"').get()!
          .n as number;
      } finally {
        db.close();
      }
    }
    assert.equal(seen, 1, "the Auth object's database was found");
    assert.equal(
      held,
      0,
      "no GitHub token and no Better Auth session is left behind",
    );

    // A person signing in again is the same person, with a second token.
    const s2 = await start(on);
    const back2 = await callback(on, s2.jar, {
      code: gh2.issueCode("ghp_octo"),
      state: new URL(s2.body.url).searchParams.get("state")!,
    });
    assert.equal(back2.status, 302);
    jarOf(back2, s2.jar);
    const again = await (await bridge(on, s2.jar, { agent: "claude-1" }))
      .text()
      .then(JSON.parse);
    assert.equal(again.agent, "octocat.claude-1");

    // A used code, a state this browser did not start, a person the user list refuses: each ends at
    // the error page with a code, and nothing is minted.
    const s3 = await start(on);
    const used = await callback(on, s3.jar, {
      code,
      state: new URL(s3.body.url).searchParams.get("state")!,
    });
    assert.equal(used.status, 302);
    assert.match(used.headers.get("location")!, /error=/);
    assert.equal((await bridge(on, s3.jar)).status, 401);
    const s4 = await start(on);
    const forged = await callback(on, new Map(), {
      code: gh2.issueCode("ghp_octo"),
      state: new URL(s4.body.url).searchParams.get("state")!,
    });
    assert.match(forged.headers.get("location")!, /error=/);
    const s5 = await start(on);
    const stranger = await callback(on, s5.jar, {
      code: gh2.issueCode("ghp_hubot"),
      state: new URL(s5.body.url).searchParams.get("state")!,
    });
    assert.equal(stranger.status, 302);
    assert.match(
      stranger.headers.get("location")!,
      /^\/login\?error=org_membership_required/i,
    );
    jarOf(stranger, s5.jar);
    assert.equal(
      (await bridge(on, s5.jar)).status,
      401,
      "a refused person has no session to exchange",
    );

    // The flow is off without the broker secret (or the client secret): no start, no bridge.
    assert.equal((await start(noSecret)).res.status, 501);
    assert.equal((await start(off)).res.status, 501);
    assert.equal((await bridge(noSecret, new Map())).status, 501);
    // The old web route is gone.
    assert.ok(
      [401, 404].includes(
        (
          await post(on.url, "/auth/web", {
            code,
            redirect_uri: `${APP}/auth/callback/github`,
          })
        ).status,
      ),
    );
  } finally {
    for (const s of [on, noSecret, off]) {
      await s.stop();
      s.cleanup();
    }
    await gh2.close();
  }
});

// ---- the pod gate ------------------------------------------------------------------

test("the pod gate: /auth/verify, the ticket, the callback and the host-bound cookie", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const APP = {
    id: 4242,
    publicKey,
    installations: { "acme/hello": 1 },
    permissions: { "acme/hello": { octocat: "write", hubot: "write" } },
  };
  const gh2 = await fakeGithub({ users: USERS, app: APP });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh2.url,
      GATEWAY_GITHUB_URL: gh2.url,
      GATEWAY_GITHUB_REPOS: "acme/hello",
      GATEWAY_GITHUB_APP_ID: String(APP.id),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      // GATEWAY_POD_ZONE and GATEWAY_APP_ORIGIN unset: derived from the public origin.
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY: privateKey,
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    },
  });
  const verify = async (
    host: string,
    { cookie = "", uri = "/c/1?x=1", proto = "https" } = {},
  ) => {
    const r = await fetch(`${s.url}/auth/verify`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": host,
        "x-forwarded-uri": uri,
        "x-forwarded-proto": proto,
        ...(cookie ? { cookie } : {}),
      },
    });
    return {
      status: r.status,
      location: r.headers.get("location"),
      user: r.headers.get("x-forwarded-user"),
      cache: r.headers.get("cache-control"),
      body: await r.text(),
    };
  };
  const setCookie = (r: Response) => r.headers.get("set-cookie") ?? "";
  const cookieOf = (r: Response) => setCookie(r).split(";")[0];
  // A sign-in as a browser begins it: the gate's redirect to the app sets the nonce cookie on the pod host and
  // carries its digest as `bind`, which is what the app hands back when it asks for the ticket.
  const begin = async (host: string) => {
    const r = await fetch(`${s.url}/auth/verify`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": host,
        "x-forwarded-uri": "/",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(r.status, 302);
    return {
      nonce: cookieOf(r),
      bind: new URL(r.headers.get("location")!).searchParams.get("bind"),
      response: r,
    };
  };
  try {
    const octo = (
      await post(s.url, "/auth/token", { github_token: "ghp_octo" })
    ).data;
    assert.match(octo.token, /^cbt_/);

    // No cookie: a 302 to the app's /auth/pod carrying the full URL, for a host under the zone only.
    let v = await verify("dev-octocat.clanker.test");
    assert.equal(v.status, 302);
    assert.match(
      v.location!,
      /^https:\/\/app\.clanker\.test\/auth\/pod\?next=/,
    );
    assert.equal(
      new URL(v.location!).searchParams.get("next"),
      "https://dev-octocat.clanker.test/c/1?x=1",
    );
    assert.match(
      new URL(v.location!).searchParams.get("bind")!,
      /^[0-9a-f]{64}$/,
    );
    assert.equal(v.cache, "no-store");
    assert.equal(v.user, null);
    v = await verify("web-dev-octocat.clanker.test:443", {
      uri: "/",
      proto: "http",
    });
    assert.equal(
      new URL(v.location!).searchParams.get("next"),
      "http://web-dev-octocat.clanker.test/",
    );
    // The sign-in's own cookie: host-only (`__Host-`), HttpOnly, Secure, Lax, short-lived, and no Domain.
    const began = await begin("dev-octocat.clanker.test");
    assert.match(
      setCookie(began.response),
      /^__Host-cn_pod_nonce=[0-9a-f]{32}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
    );
    assert.ok(!setCookie(began.response).includes("Domain="));
    // A browser that already holds one keeps it (the requests a page makes at once do not replace it).
    const again = await fetch(`${s.url}/auth/verify`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": "dev-octocat.clanker.test",
        "x-forwarded-uri": "/",
        cookie: began.nonce!,
      },
    });
    assert.equal(cookieOf(again), began.nonce);
    assert.equal(
      new URL(again.headers.get("location")!).searchParams.get("bind"),
      began.bind,
    );
    // The bind is a digest: it is not the cookie's value.
    assert.ok(!began.bind!.includes(began.nonce!.split("=")[1]!));
    for (const outside of [
      "evil.example",
      "clanker.test.evil.example",
      "api.clanker.test",
      "app.clanker.test",
      "",
      "-bad.clanker.test",
      "clanker.test",
      "www.clanker.test",
      "x.api.clanker.test",
    ]) {
      v = await verify(outside);
      assert.equal(v.status, 403, `${outside} is refused`);
    }

    // The ticket: a signed-in person, a host under the zone, 201 with a 60 s single-use ticket.
    const first = await begin("dev-octocat.clanker.test");
    const r = await post(
      s.url,
      "/auth/pod-ticket",
      { host: "dev-octocat.clanker.test", bind: first.bind },
      octo.token,
    );
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.ticket, /^cpt_[A-Za-z0-9_-]{43}$/);
    assert.equal(r.data.host, "dev-octocat.clanker.test");
    assert.ok(
      r.data.expires_at - Date.now() <= 60_000 &&
        r.data.expires_at - Date.now() > 50_000,
    );
    const ticket = r.data.ticket;
    assert.equal(
      (
        await post(s.url, "/auth/pod-ticket", {
          host: "dev-octocat.clanker.test",
          bind: first.bind,
        })
      ).status,
      401,
      "a bearer is required",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "evil.example", bind: first.bind },
          octo.token,
        )
      ).data.code,
      "bad_host",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "api.clanker.test", bind: first.bind },
          octo.token,
        )
      ).data.code,
      "bad_host",
      "never the gateway's own host",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "clanker.test", bind: first.bind },
          octo.token,
        )
      ).data.code,
      "bad_host",
      "never the zone itself",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "www.clanker.test", bind: first.bind },
          octo.token,
        )
      ).data.code,
      "bad_host",
      "never a service name of the project",
    );
    assert.equal(
      (await post(s.url, "/auth/pod-ticket", { bind: first.bind }, octo.token))
        .data.code,
      "bad_host",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "dev-octocat.clanker.test" },
          octo.token,
        )
      ).data.code,
      "bind_required",
      "a ticket names the sign-in it is for",
    );
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "dev-octocat.clanker.test", bind: "nope" },
          octo.token,
        )
      ).data.code,
      "bind_required",
    );
    const agent = (
      await post(s.url, "/auth/agent-token", { agent: "pod" }, octo.token)
    ).data;
    assert.equal(
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "dev-octocat.clanker.test", bind: first.bind },
          agent.token,
        )
      ).data.code,
      "person_only",
    );

    // The callback on the pod host: the host must be the ticket's; the first use sets the cookie, the second is refused.
    const callback = (
      host: string,
      t: string,
      next: string,
      nonce = first.nonce,
    ) =>
      fetch(
        `${s.url}/.cn/auth/callback?ticket=${encodeURIComponent(t)}${next ? `&next=${encodeURIComponent(next)}` : ""}`,
        {
          redirect: "manual",
          headers: {
            "x-forwarded-host": host,
            ...(nonce ? { cookie: nonce } : {}),
          },
        },
      );
    const other = await post(
      s.url,
      "/auth/pod-ticket",
      { host: "dev-octocat.clanker.test", bind: first.bind },
      octo.token,
    );
    let cb = await callback(
      "web-dev-octocat.clanker.test",
      other.data.ticket,
      "/x",
    );
    assert.equal(cb.status, 403, "a ticket for another host is refused");
    cb = await callback("dev-octocat.clanker.test", other.data.ticket, "/x");
    assert.equal(cb.status, 403, "...and spent by the attempt");
    // A ticket without the cookie it was bound to opens nothing -- an attacker's own ticket sent to a victim's
    // browser (no cookie, or the cookie of a sign-in that began there) signs nobody in as the attacker.
    const mint = async () =>
      (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "dev-octocat.clanker.test", bind: first.bind },
          octo.token,
        )
      ).data.ticket;
    const forged = await mint();
    cb = await callback("dev-octocat.clanker.test", forged, "/x", "");
    assert.equal(cb.status, 403, "no nonce cookie");
    assert.equal(setCookie(cb), "", "and no cookie is set");
    cb = await callback(
      "dev-octocat.clanker.test",
      forged,
      "/x",
      "__Host-cn_pod_nonce=not-a-nonce",
    );
    assert.equal(cb.status, 403, "a cookie that is no nonce");
    // Neither spent it: it still opens in the browser it was bound to.
    cb = await callback("dev-octocat.clanker.test", forged, "/x");
    assert.equal(cb.status, 302, "the browser that began the sign-in");
    // Another browser's nonce cookie (a sign-in that began there): refused, and the ticket is spent by the attempt.
    const victim = await begin("dev-octocat.clanker.test");
    assert.notEqual(victim.nonce, first.nonce);
    const sent = await mint();
    cb = await callback("dev-octocat.clanker.test", sent, "/x", victim.nonce);
    assert.equal(cb.status, 403, "another browser's nonce cookie");
    assert.equal(setCookie(cb), "");
    assert.equal(
      (await callback("dev-octocat.clanker.test", sent, "/x")).status,
      403,
      "...and spent by the attempt",
    );
    cb = await callback("dev-octocat.clanker.test", ticket, "/c/1?x=1");
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get("location"), "/c/1?x=1");
    const cookies = cb.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    assert.match(
      cookies[0]!,
      /^__Host-cn_pod=v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=43200$/,
    );
    assert.match(
      cookies[1]!,
      /^__Host-cn_pod_nonce=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/,
      "the nonce is spent with the ticket",
    );
    assert.ok(
      !setCookie(cb).includes("Domain="),
      "host-only: no Domain attribute",
    );
    assert.ok(
      !setCookie(cb).includes(octo.token) &&
        !cb.headers.get("location")!.includes(octo.token),
    );
    const cookie = cookies[0]!.split(";")[0];
    cb = await callback("dev-octocat.clanker.test", ticket, "/again");
    assert.equal(cb.status, 403, "single-use");
    assert.equal(
      (await callback("dev-octocat.clanker.test", "cpt_nope", "/")).status,
      400,
    );
    // The landing path is this host's own: never another origin, never the callback itself.
    const t2 = (
      await post(
        s.url,
        "/auth/pod-ticket",
        { host: "dev-octocat.clanker.test", bind: first.bind },
        octo.token,
      )
    ).data.ticket;
    cb = await callback(
      "dev-octocat.clanker.test",
      t2,
      "https://evil.example/",
    );
    assert.equal(cb.headers.get("location"), "/");
    const t3 = (
      await post(
        s.url,
        "/auth/pod-ticket",
        { host: "dev-octocat.clanker.test", bind: first.bind },
        octo.token,
      )
    ).data.ticket;
    assert.equal(
      (
        await callback("dev-octocat.clanker.test", t3, "//evil.example/")
      ).headers.get("location"),
      "/",
    );
    // The callback on the zone itself, or a name that is no pod's, is refused whatever it carries.
    for (const name of [
      "clanker.test",
      "www.clanker.test",
      "api.clanker.test",
    ]) {
      const t = (
        await post(
          s.url,
          "/auth/pod-ticket",
          { host: "dev-octocat.clanker.test", bind: first.bind },
          octo.token,
        )
      ).data.ticket;
      assert.equal(
        (await callback(name, t, "/")).status,
        403,
        `${name} signs nobody in`,
      );
    }
    // The same route by its gateway-side name.
    assert.equal(
      (
        await fetch(`${s.url}/auth/pod/callback?ticket=cpt_nope`, {
          redirect: "manual",
          headers: { "x-forwarded-host": "dev-octocat.clanker.test" },
        })
      ).status,
      400,
    );

    // With the cookie: 200 and X-Forwarded-User for THIS host only; a tampered or expired one is a 302.
    v = await verify("dev-octocat.clanker.test", { cookie });
    assert.equal(v.status, 200, v.body);
    assert.equal(v.user, "octocat");
    v = await verify("web-dev-octocat.clanker.test", { cookie });
    assert.equal(v.status, 302, "a cookie for another host");
    v = await verify("dev-octocat.clanker.test", {
      cookie: cookie!.slice(0, -1) + (cookie!.endsWith("0") ? "1" : "0"),
    });
    assert.equal(v.status, 302, "a tampered signature");
    const [, payload] = cookie!.replace(/^__Host-cn_pod=/, "").split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.deepEqual(Object.keys(claims).sort(), [
      "exp",
      "host",
      "id",
      "login",
    ]);
    assert.equal(claims.host, "dev-octocat.clanker.test");
    assert.equal(claims.login, "octocat");
    assert.equal(claims.id, 1001);
    assert.ok(
      claims.exp - Date.now() <= 43200_000 &&
        claims.exp - Date.now() > 43000_000,
    );
    // Expired: the same claims with a past exp, re-signed with the real key, which only the server holds -- so forge the shape instead.
    const expired = `__Host-cn_pod=v1.${Buffer.from(JSON.stringify({ ...claims, exp: Date.now() - 1 })).toString("base64url")}.${"0".repeat(64)}`;
    assert.equal(
      (await verify("dev-octocat.clanker.test", { cookie: expired })).status,
      302,
    );
    const { mintPodCookie } = await import("../src/auth/pod-gate.ts");
    const env = {
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    };
    const signedExpired = await mintPodCookie(env, "dev-octocat.clanker.test", {
      login: "octocat",
      github_id: 1001,
      exp: Date.now() - 1,
    });
    assert.equal(
      (
        await verify("dev-octocat.clanker.test", {
          cookie: `__Host-cn_pod=${signedExpired}`,
        })
      ).status,
      302,
      "expired, validly signed",
    );
    const signedLive = await mintPodCookie(env, "dev-octocat.clanker.test", {
      login: "octocat",
      github_id: 1001,
      exp: Date.now() + 60_000,
    });
    assert.equal(
      (
        await verify("dev-octocat.clanker.test", {
          cookie: `__Host-cn_pod=${signedLive}`,
        })
      ).status,
      200,
      "the cookie is an HMAC under the broker secret's derived key",
    );
    // The unprefixed name is the one a sibling hostname can plant (a cookie for the parent domain):
    // even a validly signed value under it admits nobody.
    assert.equal(
      (
        await verify("dev-octocat.clanker.test", {
          cookie: `cn_pod=${signedLive}`,
        })
      ).status,
      302,
      "the old, plantable name is not read",
    );

    // Logout clears the cookie on that host.
    const out = await fetch(`${s.url}/.cn/auth/logout`, {
      headers: { "x-forwarded-host": "dev-octocat.clanker.test" },
    });
    assert.equal(out.status, 200);
    assert.match(
      setCookie(out),
      /^__Host-cn_pod=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/,
    );

    // Losing push access on GitHub closes every pod at the next recheck.
    APP.permissions["acme/hello"].octocat = "read";
    assert.equal(
      (await verify("dev-octocat.clanker.test", { cookie })).status,
      200,
      "within the recheck window the last answer stands",
    );
    await sleep(10_500);
    v = await verify("dev-octocat.clanker.test", { cookie });
    assert.equal(v.status, 302, "revoked push access");
    assert.equal(v.user, null);

    // The tickets table holds hashes only, and the GitHub token never lands.
    const files: string[] = [];
    const walk = (d: string) =>
      readdirSync(d).forEach((f) =>
        statSync(path.join(d, f)).isDirectory()
          ? walk(path.join(d, f))
          : files.push(path.join(d, f)),
      );
    walk(path.join(s.dataDir, "objects"));
    for (const f of files) {
      const bytes = readFileSync(f).toString("latin1");
      assert.ok(
        !bytes.includes(ticket) && !bytes.includes("ghp_octo"),
        `${f} holds a ticket or a GitHub token`,
      );
    }
  } finally {
    await s.stop();
    s.cleanup();
    await gh2.close();
  }
});

test("the pod gate is off on a server that knows no zone, and open on an open server", async () => {
  const s = await testServer({
    github: { GATEWAY_GITHUB_API: gh.url, GATEWAY_GITHUB_USERS: "octocat" },
  });
  const open = await testServer();
  try {
    const r = await fetch(`${s.url}/auth/verify`, {
      redirect: "manual",
      headers: { "x-forwarded-host": "dev-octocat.clanker.test" },
    });
    assert.equal(r.status, 503);
    const explicit = await testServer({
      github: {
        GATEWAY_GITHUB_API: gh.url,
        GATEWAY_GITHUB_USERS: "octocat",
        GATEWAY_POD_ZONE: "pods.example",
        GATEWAY_APP_ORIGIN: "https://chat.example/",
      },
      secrets: { GATEWAY_BROKER_SECRET: "s".repeat(32) },
    });
    try {
      const e = await fetch(`${explicit.url}/auth/verify`, {
        redirect: "manual",
        headers: {
          "x-forwarded-host": "dev-a.pods.example",
          "x-forwarded-uri": "/",
        },
      });
      assert.equal(e.status, 302);
      assert.equal(
        new URL(e.headers.get("location")!).origin +
          new URL(e.headers.get("location")!).pathname,
        "https://chat.example/auth/pod",
      );
      assert.equal(
        new URL(e.headers.get("location")!).searchParams.get("next"),
        "https://dev-a.pods.example/",
      );
      assert.equal(
        (
          await fetch(`${explicit.url}/auth/verify`, {
            redirect: "manual",
            headers: { "x-forwarded-host": "dev-a.clanker.test" },
          })
        ).status,
        403,
      );
    } finally {
      await explicit.stop();
      explicit.cleanup();
    }
    const o = await fetch(`${open.url}/auth/verify`, {
      redirect: "manual",
      headers: { "x-forwarded-host": "dev-octocat.clanker.test" },
    });
    assert.equal(o.status, 200, "open mode has no principals and no gate");
    assert.equal(o.headers.get("x-forwarded-user"), null);
  } finally {
    await s.stop();
    s.cleanup();
    await open.stop();
    open.cleanup();
  }
});

test("incoming hooks on a signed-in server: managed with a token, posted to with the URL alone", async () => {
  // hook URLs are signed under the broker secret: this one holds it
  const hs = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
    secrets: {
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    },
  });
  try {
    await hooksOnASignedInServer(hs);
  } finally {
    await hs.stop();
    hs.cleanup();
  }
});

async function hooksOnASignedInServer(srv: { url: string }) {
  const mint = async (githubToken: string, agent?: string) =>
    (await post(srv.url, "/auth/token", { github_token: githubToken, agent }))
      .data;
  const octo = await mint("ghp_octo");
  const hubot = await mint("ghp_hubot");
  const as = client(srv.url, WS + "-hooks", { token: octo.token });
  const hb = client(srv.url, WS + "-hooks", { token: hubot.token });
  const anon = client(srv.url, WS + "-hooks");
  // The workspace's board, made by octocat; the hook posts into one of its channels.
  const boardName = (WS + "-hooks").toLowerCase();
  const board = async (
    token: string,
    method: string,
    p: string,
    body?: { name: string },
    base = `/b/${boardName}`,
  ) => {
    const r = await fetch(`${srv.url}${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      data: await r
        .text()
        .then(JSON.parse)
        .catch(() => null),
    };
  };
  assert.equal(
    (await board(octo.token, "POST", "", { name: boardName }, "/b")).status,
    201,
  );
  assert.equal(
    (await anon("POST", "/hooks", { channel: "apps", name: "x" })).status,
    401,
    "managing needs a token",
  );
  const agent = await mint("ghp_octo", "claude");
  assert.equal(
    (
      await client(srv.url, WS + "-hooks", { token: agent.token })(
        "POST",
        "/hooks",
        { channel: "apps", name: "x" },
      )
    ).status,
    403,
    "an agent's token makes no hook",
  );
  const made = await as("POST", "/hooks", { channel: "apps", name: "App" });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(
    (await hb("GET", "/hooks")).data.hooks.length,
    0,
    "a hook is listed to its maker only",
  );
  assert.equal(
    (await hb("DELETE", `/hooks/${encodeURIComponent(made.data.id)}`)).status,
    404,
  );
  // the URL alone posts: no token, no cookie
  const r = await fetch(made.data.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello from an app" }),
  });
  assert.equal(r.status, 201);
  const history = await board(hubot.token, "GET", "/messages?channel=apps");
  assert.equal(
    history.data.messages.at(-1).by.actor,
    "gateway:user:octocat+hook-app",
    "posted as a profile of the person who made the hook",
  );
  // and a bearer token buys it nothing else
  const withToken = await fetch(
    made.data.url.replace(/.$/, (c: string) => (c === "0" ? "1" : "0")),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${octo.token}`,
        "content-type": "application/json",
      },
      body: '{"text":"x"}',
    },
  );
  assert.equal(withToken.status, 404);
}

test("a frontend's token on a signed-in server: its board only, never a gateway token", async () => {
  const octo = await mint("ghp_octo");
  const hubot = await mint("ghp_hubot");
  const call = async (
    token: string | null,
    method: string,
    p: string,
    body?: unknown,
  ) => {
    const r = await fetch(`${srv.url}${p}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      data: await r
        .text()
        .then(JSON.parse)
        .catch(() => null),
    };
  };
  assert.equal(
    (await call(octo.token, "POST", "/b", { name: "fronted" })).status,
    201,
  );
  const origin = "https://board.example.org";
  assert.equal(
    (await call(hubot.token, "POST", "/b/fronted/x/frontends", { origin }))
      .status,
    403,
    "a member does not manage the board",
  );
  assert.equal(
    (await call(octo.token, "POST", "/b/fronted/x/frontends", { origin }))
      .status,
    201,
  );
  // An agent's token asks for no ticket; a person's does.
  const agent = await mint("ghp_hubot", "claude");
  assert.equal(
    (
      await call(agent.token, "POST", "/b/fronted/x/frontends/ticket", {
        origin,
      })
    ).status,
    403,
  );
  const ticket = await call(
    hubot.token,
    "POST",
    "/b/fronted/x/frontends/ticket",
    { origin },
  );
  assert.equal(ticket.status, 201);
  const session = await call(null, "POST", "/b/fronted/x/frontends/session", {
    ticket: ticket.data.ticket,
  });
  assert.equal(session.status, 201);
  assert.equal(session.data.login, "hubot");
  const front = session.data.token;
  assert.match(front, /^cbf_/);
  // On its board it is hubot, as a profile.
  const posted = await call(front, "POST", "/b/fronted/messages", {
    channel: "general",
    text: "hi",
  });
  assert.equal(posted.status, 201);
  const by = (posted.data.message ?? posted.data).by;
  assert.deepEqual(
    { principal: by.principal, profile: by.profile },
    { principal: "gateway:user:hubot", profile: "web-board-example-org" },
  );
  // Everywhere else it is no credential.
  for (const p of [
    "/auth/whoami",
    "/auth/tokens",
    `/w/${WS}`,
    `/w/${WS}/agents`,
  ])
    assert.equal((await call(front, "GET", p)).status, 401, p);
  assert.equal(
    (await call(front, "POST", "/auth/agent-token", { agent: "x" })).status,
    401,
  );
  // Nor can it hand an agent a sign-in code, read one or drop one (the person's own token can reach the route).
  const loginRoutes = [
    ["POST", `/w/${WS}/agents/hubot.pod/login`, { ask: "1", secret: "x" }],
    ["POST", `/w/${WS}/agents/hubot/login`, { ask: "1", secret: "x" }],
    ["GET", `/w/${WS}/agents/hubot.pod/login/1`],
    ["DELETE", `/w/${WS}/agents/hubot.pod/login/1`],
  ] as [string, string, object?][];
  for (const [method, p, body] of loginRoutes)
    assert.equal(
      (await call(front, method, p, body)).status,
      401,
      `${method} ${p}`,
    );
  assert.equal(
    (
      await call(hubot.token, "POST", `/w/${WS}/agents/hubot/login`, {
        ask: "no-such-ask",
        secret: "x",
      })
    ).status,
    404,
    "the same route is reached by the person's own token and finds no such ask",
  );
  assert.equal((await call(front, "GET", "/b")).status, 403);
});
