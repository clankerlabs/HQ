// Who may use a workspace (`/w/:ws`): it is as open as its board. A signed-in caller the board of the
// same name lets read may read every route of the workspace, one it lets post may write to it, and
// one it lets do neither is refused 403 `not_member`, an agent's token included. Without a board of
// that name nothing decides and every admitted person is in, as before boards.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fakeGithub, testServer, wsClient } from "./helpers.ts";
import { call as callAt } from "./two-hqs-kit.ts";

const USERS = {
  ghp_octo: { login: "octo", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
  ghp_mona: { login: "mona", id: 1003 },
};
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let srv: Awaited<ReturnType<typeof testServer>>;
let octo: string;
let hubot: string;
let mona: string;

const call = (token: string, method: string, p: string, body?: unknown) =>
  callAt(srv.url, token, method, p, body);
const mint = async (githubToken: string) =>
  (
    await (
      await fetch(`${srv.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: githubToken }),
      })
    )
      .text()
      .then(JSON.parse)
  ).token;
const agentOf = async (personToken: string, name: string) =>
  (await call(personToken, "POST", "/auth/agent-token", { agent: name })).data
    .token;

before(async () => {
  gh = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["octo", "hubot", "mona"] },
  });
  srv = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
  octo = await mint("ghp_octo");
  hubot = await mint("ghp_hubot");
  mona = await mint("ghp_mona");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
});

const makeBoard = async (name: string) =>
  assert.equal((await call(octo, "POST", "/b", { name })).status, 201);
const closeBoard = async (name: string) => {
  // The board's two default grants for every person and every project: revoking them leaves the board to the ones named.
  const grants = (await call(octo, "GET", `/b/${name}/grants`)).data.grants;
  for (const g of grants.filter((x: { principals: { kind: string }[] }) =>
    x.principals.some(
      (p: { kind: string }) =>
        p.kind === "all-users" || p.kind === "all-projects",
    ),
  )) {
    assert.equal(
      (await call(octo, "POST", `/b/${name}/grants/${g.id}/revoke`, {})).status,
      200,
    );
  }
};
const letIn = async (name: string, userId: string, can: string[]) =>
  assert.equal(
    (
      await call(octo, "POST", `/b/${name}/grants`, {
        principals: [{ kind: "user", userId }],
        can: { "*": can },
      })
    ).status,
    200,
  );

test("a workspace whose board lets every person in is open to every admitted person, as before", async () => {
  await makeBoard("open-ws");
  assert.equal((await call(hubot, "GET", "/w/open-ws")).status, 200);
  assert.equal(
    (await call(hubot, "POST", "/w/open-ws/agents/hubot/heartbeat", {})).status,
    200,
  );
});

test("a workspace with no board of its name is open to every admitted person", async () => {
  assert.equal((await call(mona, "GET", "/w/no-board-ws")).status, 200);
  assert.equal(
    (await call(mona, "POST", "/w/no-board-ws/agents/mona/heartbeat", {}))
      .status,
    200,
  );
});

test("a board closed to a person closes the workspace to them: every route, read and write, and their agents", async () => {
  await makeBoard("closed-ws");
  await closeBoard("closed-ws");
  await letIn("closed-ws", "hubot", ["read", "post"]);
  const monaAgent = await agentOf(mona, "pod");
  const hubotAgent = await agentOf(hubot, "pod");
  for (const [method, p, body] of [
    ["GET", "/w/closed-ws"],
    ["GET", "/w/closed-ws/summary"],
    ["GET", "/w/closed-ws/events"],
    ["GET", "/w/closed-ws/repos"],
    ["GET", "/w/closed-ws/agents"],
    ["GET", "/w/closed-ws/peers?agent=mona"],
    ["GET", "/w/closed-ws/overview"],
    ["GET", "/w/closed-ws/activity"],
    ["GET", "/w/closed-ws/hooks"],
    ["POST", "/w/closed-ws/agents/mona/heartbeat", {}],
    ["POST", "/w/closed-ws/repos/x/head", { sha: "a".repeat(40) }],
    ["POST", "/w/closed-ws/agents/mona/activity", { kind: "run.started" }],
    ["DELETE", "/w/closed-ws/agents/mona"],
  ] as [string, string, object?][]) {
    for (const [who, token] of [
      ["mona", mona],
      ["mona's agent", monaAgent],
    ]) {
      const r = await call(token, method, p, body);
      assert.equal(r.status, 403, `${who}: ${method} ${p}`);
      assert.equal(r.data.code, "not_member", `${who}: ${method} ${p}`);
    }
  }
  // The socket upgrade is a GET like the rest.
  const sock = wsClient(srv.url, "closed-ws", { agent: "mona", token: mona });
  await assert.rejects(sock.opened);
  // The ones the board lets in are in, and so are their agents.
  assert.equal((await call(hubot, "GET", "/w/closed-ws")).status, 200);
  assert.equal(
    (
      await call(
        hubotAgent,
        "POST",
        "/w/closed-ws/agents/hubot.pod/heartbeat",
        {},
      )
    ).status,
    200,
  );
  assert.equal((await call(octo, "GET", "/w/closed-ws/summary")).status, 200);
});

test("a member who may only read reads and cannot write", async () => {
  await makeBoard("read-ws");
  await closeBoard("read-ws");
  await letIn("read-ws", "mona", ["read"]);
  assert.equal((await call(mona, "GET", "/w/read-ws")).status, 200);
  assert.equal((await call(mona, "GET", "/w/read-ws/agents")).status, 200);
  const w = await call(mona, "POST", "/w/read-ws/agents/mona/heartbeat", {});
  assert.equal(w.status, 403);
  assert.equal(w.data.code, "not_member");
  // The socket registers presence with its `heartbeat` message, which is a write: a read-only member is refused the upgrade too.
  const sock = wsClient(srv.url, "read-ws", { agent: "mona", token: mona });
  await assert.rejects(sock.opened);
});

test("membership is per workspace: the one who is out of one is in another, and a revoked grant takes effect at once", async () => {
  assert.equal((await call(mona, "GET", "/w/open-ws")).status, 200);
  assert.equal((await call(mona, "GET", "/w/closed-ws")).status, 403);
  await makeBoard("later-ws");
  assert.equal((await call(mona, "GET", "/w/later-ws")).status, 200);
  await closeBoard("later-ws");
  assert.equal(
    (await call(mona, "GET", "/w/later-ws")).status,
    403,
    "closing the board closes the workspace",
  );
});
