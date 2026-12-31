// The workspace's repository list is data an admitted person writes and every syncing agent acts
// on (`git clone <url>`, `git fetch origin <branch>`). What holds:
//   - an agent's token cannot rewrite any workspace's list, and neither can a person who does
//     not manage the workspace's board;
//   - `url` and `branch` are checked before they reach git, so `--upload-pack=...` runs no program;
//   - the client passes both to git after `--end-of-options`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createClient } from "@clankerlabs/coordinator/client/client";
import {
  branchProblem,
  repoUrlProblem,
} from "@clankerlabs/coordinator/repositories/repo-spec";
import { standIn, git, tempDir } from "@clankerlabs/common/testing";
import { testServer, client, fakeGithub, makeRemote } from "./helpers.ts";

const USERS = {
  ghp_alice: { login: "alice", id: 2001 },
  ghp_bob: { login: "bob", id: 2002 },
};
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let srv: Awaited<ReturnType<typeof testServer>>;
const WS = "repos-" + Date.now().toString(36);

async function post(
  p: string,
  body: { github_token: string; agent: string | undefined } | { name: string },
  token?: string,
) {
  const r = await fetch(srv.url + p, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.text().then(JSON.parse) };
}
const mint = async (githubToken: string, agent?: string) =>
  (await post("/auth/token", { github_token: githubToken, agent })).data;

before(async () => {
  gh = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["alice", "bob"] },
  });
  srv = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
});

test("the validators: what git may be handed and what it may not", () => {
  for (const ok of [
    "https://github.com/acme/api.git",
    "ssh://git@github.com/acme/api.git",
    "ssh://git@github.com:2222/acme/api.git",
    "git@github.com:acme/api.git",
  ])
    assert.equal(repoUrlProblem(ok), null, ok);
  for (const bad of [
    "",
    "u",
    "--upload-pack=touch /tmp/x",
    "-oProxyCommand=id",
    "ext::sh -c id",
    "file:///etc",
    "/etc/passwd",
    "http://example.com/a.git",
    "https://user:pw@example.com/a.git",
    "ssh://-oProxyCommand=id/x",
    "https://example.com/a b",
    "git@host:-oProxyCommand=id",
  ])
    assert.ok(repoUrlProblem(bad), `${bad} is refused`);
  assert.equal(
    repoUrlProblem("/srv/git/x.git", { local: true }),
    null,
    "a folder, on a server of this machine",
  );
  assert.ok(repoUrlProblem("--x", { local: true }));
  for (const ok of ["main", "develop", "release/1.2", "feature/a_b-c+d"])
    assert.equal(branchProblem(ok), null, ok);
  for (const bad of [
    "",
    "--upload-pack=touch /tmp/x",
    "-f",
    "a..b",
    "refs/heads/x:refs/heads/y",
    "+refs/*:refs/*",
    "x.lock",
    "a b",
    "a//b",
    "a/",
    "x@{1}",
  ])
    assert.ok(branchProblem(bad), `${bad} is refused`);
});

test("open mode: a url or branch git would read as an option is refused where it is written", async () => {
  const open = await testServer();
  try {
    const api = client(open.url, "manifest-open");
    for (const body of [
      { url: "--upload-pack=touch /tmp/x" },
      { url: "ext::sh -c id" },
      {
        url: "https://example.com/a.git",
        branch: "--upload-pack=touch /tmp/x",
      },
      { url: "https://example.com/a.git", branch: "+refs/*:refs/*" },
    ]) {
      const r = await api("PUT", "/repos/api", body);
      assert.equal(
        r.status,
        400,
        JSON.stringify(body) + " " + JSON.stringify(r.data),
      );
      assert.equal(r.data.code, "bad_request");
    }
    assert.equal(
      (await api("GET", "/repos")).data.length,
      0,
      "nothing was stored",
    );
    assert.equal(
      (
        await api("PUT", "/repos/api", {
          url: "https://example.com/a.git",
          branch: "release/1.2",
        })
      ).status,
      201,
    );
    assert.equal(
      (await api("PUT", "/repos/local", { url: "/srv/git/local.git" })).status,
      201,
      "a folder is the local server's own business",
    );
  } finally {
    await open.stop();
    open.cleanup();
  }
});

test("only a person who manages the workspace's board rewrites its repositories", async () => {
  const alice = await mint("ghp_alice");
  const bob = await mint("ghp_bob");
  const aliceAgent = await mint("ghp_alice", "claude");
  // The workspace's board is alice's: she manages it, bob is a member.
  assert.equal((await post("/b", { name: WS }, alice.token)).status, 201);
  const as = (token: string) => client(srv.url, WS, { token });
  const put = { url: "https://example.com/api.git", branch: "main" };

  for (const path of [
    "/repos/api",
    "/repos/api/",
    "//repos//api",
    "/repos//api//",
  ]) {
    const r = await as(aliceAgent.token)("PUT", path, put);
    assert.equal(
      r.status,
      403,
      `an agent's token at ${path}: ${JSON.stringify(r.data)}`,
    );
    assert.equal(r.data.code, "person_only");
    const b = await as(bob.token)("PUT", path, put);
    assert.equal(
      b.status,
      403,
      `a member at ${path}: ${JSON.stringify(b.data)}`,
    );
    assert.equal(b.data.code, "not_allowed");
  }
  assert.equal(
    (await as(aliceAgent.token)("POST", "/repos/api", put)).status,
    403,
    "POST is the same write",
  );
  assert.equal(
    (await as(alice.token)("GET", "/repos")).data.length,
    0,
    "none of it landed",
  );

  assert.equal((await as(alice.token)("PUT", "/repos/api", put)).status, 201);
  assert.equal(
    (
      await as(alice.token)("PUT", "/repos/api", {
        url: "--upload-pack=touch /tmp/x",
      })
    ).status,
    400,
  );
  // Reading, and the head an agent publishes, stay open to every token of the workspace.
  assert.equal((await as(aliceAgent.token)("GET", "/repos")).status, 200);
  assert.equal(
    (
      await as(aliceAgent.token)("POST", "/repos/api/head", {
        sha: "a".repeat(40),
      })
    ).status,
    200,
  );
  const gone = await as(aliceAgent.token)("DELETE", "/repos/api");
  assert.equal(gone.status, 403, JSON.stringify(gone.data));
  assert.equal((await as(bob.token)("DELETE", "//repos/api")).status, 403);
  assert.equal((await as(alice.token)("DELETE", "/repos/api")).status, 200);
});

// ---- the client: nothing a manifest says reaches git as an option ---------------------------------

function fakeServer(
  repos: { name: string; url: string; branch: string; head: null }[],
) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET")
      res.end(JSON.stringify({ repos, agents: [], seq: 0 }));
    else res.end("{}");
  });
  return new Promise<{
    url: string;
    close: () => http.Server<
      typeof http.IncomingMessage,
      typeof http.ServerResponse
    >;
  }>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(server.address()! as { port?: number }).port}`,
        close: () => server.close(),
      }),
    ),
  );
}

test("the client never hands a hostile branch to git as an option", async () => {
  const dir = tempDir("repo-manifest-");
  const { origin } = makeRemote(dir);
  const root = path.join(dir, "root");
  mkdirSync(root);
  git(root, "clone", "--quiet", origin, path.join(root, "demo"));
  const mark = path.join(dir, "ran");
  const fake = await fakeServer([
    {
      name: "demo",
      url: origin,
      branch: `--upload-pack=touch ${mark} #`,
      head: null,
    },
  ]);
  try {
    const c = createClient(
      standIn({
        server: fake.url,
        workspace: "w",
        agent: "alice.x",
        root,
        token: "",
      }),
    );
    const report = await c.syncOnce();
    assert.equal(
      existsSync(mark),
      false,
      "git ran the program a branch name carried",
    );
    assert.equal(report.demo!.status, "error");
    assert.match(report.demo!.detail!, /branch/);
  } finally {
    fake.close();
  }
});

test("the client does not clone an address git would read as an option", async () => {
  const dir = tempDir("repo-manifest-");
  const root = path.join(dir, "root");
  mkdirSync(root);
  const mark = path.join(dir, "ran");
  const fake = await fakeServer([
    {
      name: "evil",
      url: `--upload-pack=touch ${mark}`,
      branch: "main",
      head: null,
    },
    { name: "evil2", url: "ext::sh -c id", branch: "main", head: null },
  ]);
  try {
    const c = createClient(
      standIn({
        server: fake.url,
        workspace: "w",
        agent: "alice.x",
        root,
        token: "",
      }),
    );
    const report = await c.syncOnce();
    assert.equal(existsSync(mark), false);
    assert.equal(report.evil!.status, "error");
    assert.equal(report.evil2!.status, "error");
    assert.match(report.evil!.detail!, /url/);
  } finally {
    fake.close();
  }
});
