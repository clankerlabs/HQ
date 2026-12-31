// Sign-in hardening: the exchange of a GitHub token is
// refused for a token this server's own OAuth client did not issue; a sign-in mode with no valid
// gate does not start; the unauthenticated endpoints that call GitHub are limited and bodies are
// bounded; a bearer in the query is for a WebSocket upgrade only; an agent's token does not list or
// revoke its owner's; a 500 names no internal detail; a malformed hook id is a 400-class answer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub, freePort } from "./helpers.ts";
import { startServer, workerdBinary } from "../src/server/serve.ts";
import { admissionProblem, authMode } from "../src/server/settings.ts";
import { renderConfig } from "../src/server/workerd-config.ts";

const USERS = {
  ghp_octo: { login: "OctoCat", id: 1001 },
  ghp_foreign: { login: "OctoCat", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
};
const BROKER = "a-broker-secret-of-at-least-32-characters!";
const CLIENT = "Iv1.hardening-test";

async function post(
  url: string,
  p: string,
  body: unknown,
  token?: string,
  headers = {},
) {
  const r = await fetch(url + p, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Json = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: r.status, data, headers: r.headers };
}
async function get(url: string, p: string, token?: string) {
  const r = await fetch(url + p, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const text = await r.text();
  let data: Json = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: r.status, data };
}

let gh: Awaited<ReturnType<typeof fakeGithub>>;
let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  gh = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["OctoCat", "hubot"] },
    foreignTokens: ["ghp_foreign"],
  });
  srv = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: CLIENT,
    },
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret,
      GATEWAY_BROKER_SECRET: BROKER,
    },
  });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
});

// ---- a token another app issued ---------------------------------------------------------------------------

test("a GitHub token another app issued is not exchanged for a gateway token", async () => {
  const r = await post(srv.url, "/auth/token", { github_token: "ghp_foreign" });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal(r.data.code, "github_token_foreign");
  assert.ok(!JSON.stringify(r.data).includes("ghp_foreign"));
});

test("a token this server's client issued is exchanged, after one audience check made with the client's own credentials", async () => {
  const before = gh.checks.length;
  const r = await post(srv.url, "/auth/token", { github_token: "ghp_octo" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.login, "octocat");
  assert.equal(gh.checks.length, before + 1);
  assert.deepEqual(gh.checks.at(-1), {
    client_id: CLIENT,
    basic_client_id: CLIENT,
  });
});

test("the device flow, whose token is this client's by construction, signs in without a second check", async () => {
  const code = (await post(srv.url, "/auth/device", {})).data;
  gh.approve(code.user_code, "ghp_hubot");
  const before = gh.checks.length;
  let t;
  for (let i = 0; i < 40; i++) {
    t = await post(srv.url, "/auth/device/token", {
      device_code: code.device_code,
    });
    if (t.status !== 202) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(t!.status, 201, JSON.stringify(t!.data));
  assert.equal(t!.data.login, "hubot");
  assert.equal(gh.checks.length, before);
});

test("a GitHub token GitHub does not know is refused", async () => {
  const r = await post(srv.url, "/auth/token", { github_token: "ghp_nobody" });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "github_token_foreign");
});

// ---- a sign-in mode needs a valid gate ---------------------------------------------------------------------------

const refuses = (
  github: Record<string, unknown>,
  auth: string | undefined,
  re: RegExp,
) =>
  assert.throws(
    () =>
      startServer({
        dataDir: tempDir("cb-gate-"),
        github: standIn(github),
        auth,
      }),
    re,
  );

test("a client id alone turns sign-in on with no gate, so the server does not start", () => {
  refuses(
    { GATEWAY_GITHUB_CLIENT_ID: "Iv1.x" },
    undefined,
    /GATEWAY_GITHUB_REPOS/,
  );
  refuses({}, "github", /GATEWAY_GITHUB_ORG/);
});

test("a malformed gate entry is an error naming the setting, not a silent drop", () => {
  refuses(
    { GATEWAY_GITHUB_REPOS: "not-a-repo" },
    undefined,
    /GATEWAY_GITHUB_REPOS.*not-a-repo/s,
  );
  // one bad entry beside a good one is still an error: the gate the owner wrote is not the gate that would run
  refuses(
    { GATEWAY_GITHUB_REPOS: "acme/app, ../evil" },
    undefined,
    /GATEWAY_GITHUB_REPOS.*\.\.\/evil/s,
  );
  refuses(
    { GATEWAY_GITHUB_ORG: "acme", GATEWAY_ADMIT: "al" },
    undefined,
    /GATEWAY_ADMIT/,
  );
  refuses(
    { GATEWAY_GITHUB_USERS: "ok, bad name" },
    undefined,
    /GATEWAY_GITHUB_USERS.*bad name/s,
  );
});

test("any one valid gate lets it be configured, and open mode needs none", () => {
  for (const github of [
    { GATEWAY_GITHUB_REPOS: "acme/app" },
    { GATEWAY_GITHUB_ORG: "acme" },
    { GATEWAY_GITHUB_USERS: "octocat" },
  ]) {
    assert.equal(admissionProblem({ github }), null, JSON.stringify(github));
  }
  assert.equal(admissionProblem({ github: {}, auth: "open" }), null);
  assert.equal(admissionProblem({ github: {} }), null);
  assert.equal(
    authMode({ github: { GATEWAY_GITHUB_REPOS: "acme/app" } }),
    "github",
  );
});

test("a Worker started anyway (the launcher bypassed) answers no sign-in and no token while no valid gate remains", async () => {
  const dir = tempDir("cb-gate-w-");
  const objectsDir = path.join(dir, "objects");
  mkdirSync(objectsDir, { recursive: true });
  const port = await freePort();
  // The rendered config of a misconfigured server, written by hand: startServer would not.
  const conf = renderConfig({
    port,
    objectsDir,
    auth: "github",
    github: {
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.x",
      GATEWAY_GITHUB_REPOS: "not-a-repo",
    },
  });
  writeFileSync(path.join(dir, "workerd.capnp"), conf);
  const child = spawn(
    workerdBinary(),
    ["serve", path.join(dir, "workerd.capnp"), "-I", "/"],
    { stdio: "ignore" },
  );
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${url}/auth/config`)).ok) break;
      } catch {
        /* not yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const r = await post(url, "/auth/token", { github_token: "ghp_octo" });
    assert.equal(r.status, 503, JSON.stringify(r.data));
    assert.equal(r.data.code, "misconfigured");
    assert.match(r.data.detail, /GATEWAY_GITHUB_REPOS/);
    const w = await get(url, "/w/anything", "cbt_whatever");
    assert.notEqual(w.status, 200);
  } finally {
    child.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- limits on the unauthenticated endpoints and on bodies ---------------------------------------------------------------------------

test("the endpoints that call GitHub for anybody are limited per address, and the extra calls never reach GitHub", async () => {
  const g = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["OctoCat"] },
    foreignTokens: [],
  });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: g.url,
      GATEWAY_GITHUB_URL: g.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: CLIENT,
    },
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: g.webSecret,
      GATEWAY_BROKER_SECRET: BROKER,
    },
    tunables: { GATEWAY_OPEN_RATE_SCALE: "1" },
  });
  try {
    const hit = (p: string, body: unknown, headers: Record<string, string>) =>
      post(s.url, p, body, undefined, headers);
    // A spoofed leftmost x-forwarded-for entry is the client's to write: the address is the last one.
    let last;
    for (let i = 0; i < 25; i++)
      last = await hit(
        "/auth/token",
        { github_token: `ghp_nobody${i}` },
        { "x-forwarded-for": `198.51.100.${i}, 203.0.113.9` },
      );
    assert.equal(last!.status, 429, JSON.stringify(last!.data));
    assert.equal(last!.data.code, "rate_limited");
    assert.match(last!.headers.get("retry-after") ?? "", /^\d+$/);
    const callsAtLimit = g.calls.length;
    assert.equal(
      (
        await hit(
          "/auth/token",
          { github_token: "ghp_nobody-again" },
          { "x-forwarded-for": "203.0.113.9" },
        )
      ).status,
      429,
    );
    assert.equal(
      g.calls.length,
      callsAtLimit,
      "a limited request does not reach GitHub",
    );
    // Another address is not held back by it.
    assert.notEqual(
      (
        await hit(
          "/auth/token",
          { github_token: "ghp_nobody-other" },
          { "x-forwarded-for": "203.0.113.77" },
        )
      ).status,
      429,
    );
    // The device flow starts are limited the same way.
    let dev;
    for (let i = 0; i < 25; i++)
      dev = await hit(
        "/auth/device",
        {},
        { "x-forwarded-for": "203.0.113.50" },
      );
    assert.equal(dev!.status, 429);
    // Where the platform states the connecting address, a forwarding header the client writes never
    // selects the bucket: twenty-five different ones from one connecting address are one address.
    let cf;
    for (let i = 0; i < 25; i++)
      cf = await hit(
        "/auth/device",
        {},
        {
          "cf-connecting-ip": "203.0.113.90",
          "x-forwarded-for": `198.51.100.${i}`,
        },
      );
    assert.equal(cf!.status, 429);
    // The web flow's start (which writes a Better Auth row per call) is limited too, far more generously.
    let web;
    for (let i = 0; i < 125; i++)
      web = await hit(
        "/auth/sign-in/social",
        { provider: "github" },
        { "x-forwarded-for": "203.0.113.60" },
      );
    assert.equal(web!.status, 429);
  } finally {
    await s.stop();
    s.cleanup();
    await g.close();
  }
});

test("a request body over the limit is 413 before it is parsed, on every JSON route", async () => {
  const octo = (
    await post(srv.url, "/auth/token", { github_token: "ghp_octo" })
  ).data.token;
  const big = JSON.stringify({ url: "x".repeat(3 * 1024 * 1024) });
  // The server answers before it has read the body and then closes the connection under a client that
  // is still sending megabytes. `fetch` reports that as a reset and never shows the answer, however often
  // it is retried on a loaded lifecycle. This client writes one piece at a time, stops writing the moment
  // an answer starts, and gives an error a moment for the answer to arrive: a reset with NO answer at
  // all is still a failure.
  // Small pieces: a server that answers and closes while megabytes are still in flight resets the
  // connection and takes the answer with it, so the body is offered in pieces, as a slow client would.
  const pieces = (text: string) => text.match(/[\s\S]{1,16384}/g);
  const sendOverLimit = (
    method: string,
    p: string,
    token: string | undefined,
    chunks: null | RegExpMatchArray,
    headers = {},
  ) =>
    new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const u = new URL(srv.url + p);
        let answered = false;
        let failTimer: ReturnType<typeof setTimeout> | null = null;
        const req = http.request({
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          method,
          agent: false,
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...headers,
          },
        });
        req.on("response", (res) => {
          answered = true;
          clearTimeout(failTimer!);
          let text = "";
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve({ status: res.statusCode, body: text });
          };
          res.setEncoding("utf8");
          res.on("data", (d) => (text += d));
          res.on("end", finish);
          res.on("close", finish);
          res.on("error", finish);
        });
        req.on("error", (e) => {
          if (answered) return;
          clearTimeout(failTimer!);
          failTimer = setTimeout(() => reject(e), 1500);
        });
        (async () => {
          for (const c of chunks!) {
            if (answered) return;
            await new Promise<void>((ok) => req.write(c, () => ok()));
            await new Promise((ok) => setTimeout(ok, 2));
          }
          if (!answered) req.end();
        })().catch(() => {});
      },
    );
  for (const [method, p, token] of [
    ["POST", "/auth/token", undefined],
    ["PUT", "/w/ws-big/repos/app", octo],
    ["POST", "/auth/agent-token", octo],
  ]) {
    const r = await sendOverLimit(method, p, token, pieces(big), {
      "content-length": String(Buffer.byteLength(big)),
    });
    assert.equal(r.status, 413, `${method} ${p}`);
    assert.equal(JSON.parse(r.body).code, "too_large");
  }
  // A chunked body that declares no length is bounded as well.
  const r = await sendOverLimit(
    "POST",
    "/auth/token",
    undefined,
    pieces("a".repeat(4 * 1024 * 1024)),
  );
  assert.equal(r.status, 413);
  // A normal body still goes through.
  assert.equal(
    (await post(srv.url, "/auth/token", { github_token: "ghp_octo" })).status,
    201,
  );
});

// ---- tokens in a query, agent tokens, unplanned failures ---------------------------------------------------------------------------

test("a token in a URL is never a credential, a WebSocket upgrade included; a socket opens with a single-use ticket", async () => {
  const octo = (
    await post(srv.url, "/auth/token", { github_token: "ghp_octo" })
  ).data.token;
  assert.equal((await get(srv.url, "/auth/whoami", octo)).status, 200);
  assert.equal(
    (await get(srv.url, `/auth/whoami?token=${octo}`)).status,
    401,
    "the query token is not a credential on a plain request",
  );
  assert.equal((await get(srv.url, `/w/ws-q?token=${octo}`)).status, 401);
  const open = (qs: string, p = "/w/ws-q/ws") =>
    new Promise<boolean>((res) => {
      const ws = new WebSocket(`${srv.url.replace(/^http/, "ws")}${p}?${qs}`);
      ws.onopen = () => {
        ws.close();
        res(true);
      };
      ws.onerror = () => res(false);
    });
  assert.equal(
    await open(`token=${octo}`),
    false,
    "a long-lived token in the query opens no socket",
  );
  const ticketFor = async (workspace: string, token = octo) => {
    const r = await post(srv.url, "/auth/ws-ticket", { workspace }, token);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.ticket;
  };
  assert.equal(
    (await post(srv.url, "/auth/ws-ticket", { workspace: "ws-q" })).status,
    401,
    "a ticket is asked with a token",
  );
  assert.equal(
    (await post(srv.url, "/auth/ws-ticket", { workspace: "a/b" }, octo)).status,
    400,
  );
  const ticket = await ticketFor("ws-q");
  assert.equal(
    await open(`ticket=${ticket}`),
    true,
    "the ticket opens the socket",
  );
  assert.equal(await open(`ticket=${ticket}`), false, "and only once");
  // Bound to the workspace it was minted for: another workspace's upgrade refuses it, and spends it.
  const other = await ticketFor("ws-q");
  assert.equal(await open(`ticket=${other}`, "/w/ws-other/ws"), false);
  assert.equal(
    await open(`ticket=${other}`),
    false,
    "a ticket tried on the wrong workspace is spent",
  );
  // Not a credential anywhere but the upgrade of its own workspace.
  const plain = await ticketFor("ws-q");
  assert.equal((await get(srv.url, `/w/ws-q?ticket=${plain}`)).status, 401);
  assert.equal(
    (await get(srv.url, `/auth/whoami?ticket=${plain}`)).status,
    401,
  );
  assert.equal(
    await open(`ticket=${plain}`),
    true,
    "a refused plain request does not spend it",
  );
});

test("an agent's token neither lists nor revokes its owner's tokens", async () => {
  const octo = (
    await post(srv.url, "/auth/token", { github_token: "ghp_octo" })
  ).data;
  const agent = (
    await post(srv.url, "/auth/agent-token", { agent: "claude-9" }, octo.token)
  ).data;
  assert.equal(agent.agent, "octocat.claude-9");
  assert.equal((await get(srv.url, "/auth/tokens", agent.token)).status, 403);
  const del = await fetch(`${srv.url}/auth/tokens/${octo.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${agent.token}` },
  });
  assert.equal(del.status, 403);
  assert.equal(
    (await get(srv.url, "/auth/whoami", octo.token)).status,
    200,
    "the person's token was not revoked",
  );
  assert.equal((await get(srv.url, "/auth/tokens", octo.token)).status, 200);
  // An agent may end its own token.
  assert.equal(
    (await post(srv.url, "/auth/logout", {}, agent.token)).status,
    200,
  );
  assert.equal((await get(srv.url, "/auth/whoami", agent.token)).status, 401);
});

test("a malformed hook id is the same bare 404 as any other wrong id, not an exception", async () => {
  for (const p of ["/hooks/%E0%A4%A/abc", "/hooks/%/abc", "/hooks/%zz/abc"]) {
    const r = await fetch(srv.url + p, { method: "POST", body: "{}" });
    assert.equal(r.status, 404, p);
  }
});

test("a failure nobody planned for answers a stable code and none of the exception's text, which goes to the log", async () => {
  const { authRoutes } = await import("../src/auth/routes.ts");
  const secret =
    "SQLITE_ERROR: no such table: tokens at /srv/gateway/objects/clankbase-auth/x.sqlite";
  const env = {
    GATEWAY_AUTH: "github",
    GATEWAY_GITHUB_ORG: "acme",
    AUTH: {
      getByName: () => ({
        tokens: {
          verify: async () => {
            throw new Error(secret);
          },
        },
      }),
    },
  };
  const logged: string[] = [];
  const errorWas = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  let r;
  try {
    const req = new Request("http://gw.test/auth/whoami", {
      headers: { authorization: "Bearer cbt_x" },
    });
    r = await authRoutes(standIn(env), req, new URL(req.url));
  } finally {
    console.error = errorWas;
  }
  assert.equal(r!.status, 500);
  const body = await r!.text();
  assert.equal(JSON.parse(body).code, "internal");
  assert.ok(!body.includes("SQLITE") && !body.includes("/srv/"), body);
  assert.ok(
    logged.some((l) => l.includes("SQLITE_ERROR")),
    "the detail is in the log",
  );
});

// ---- the broker epoch -----------------------------------------------------------

import { createHmac } from "node:crypto";
import {
  brokerCapability,
  brokerEpoch,
  brokerExpiry,
  requiresExpiry,
} from "../src/broker/capability.ts";
import { standIn, tempDir } from "@clankerlabs/common/testing";

const engineCapability = (
  secret: string,
  subject: string,
  repos: string[],
  epoch = 0,
) => {
  const key = createHmac("sha256", secret)
    .update("factory-git-broker")
    .digest("hex");
  const list = [...new Set(repos.map((r) => r.toLowerCase()))].sort().join(",");
  return createHmac("sha256", key)
    .update(
      epoch === 0
        ? `pod-repos-v1\n${subject}\n${list}`
        : `pod-repos-v2\nepoch=${epoch}\n${subject}\n${list}`,
    )
    .digest("hex");
};

test("epoch 0 keeps the original capability bytes; a later epoch is another capability", async () => {
  const repos = ["clankerlabs/hq"];
  assert.equal(
    await brokerCapability(BROKER, "github:1001", repos),
    engineCapability(BROKER, "github:1001", repos),
  );
  assert.equal(
    await brokerCapability(BROKER, "github:1001", repos, 0),
    engineCapability(BROKER, "github:1001", repos, 0),
  );
  const e1 = await brokerCapability(BROKER, "github:1001", repos, 1);
  assert.equal(e1, engineCapability(BROKER, "github:1001", repos, 1));
  assert.notEqual(e1, await brokerCapability(BROKER, "github:1001", repos, 0));
  assert.notEqual(e1, await brokerCapability(BROKER, "github:1001", repos, 2));
  assert.equal(brokerEpoch({}), 0);
  assert.equal(brokerEpoch({ GATEWAY_BROKER_EPOCH: "" }), 0);
  assert.equal(brokerEpoch({ GATEWAY_BROKER_EPOCH: "3" }), 3);
  assert.equal(brokerEpoch({ GATEWAY_BROKER_EPOCH: "-1" }), null);
  assert.equal(brokerEpoch({ GATEWAY_BROKER_EPOCH: "soon" }), null);
});

test("a server at epoch 1 refuses every capability minted at epoch 0, and accepts its own", async () => {
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_BROKER_EPOCH: "1",
    },
    secrets: { GATEWAY_BROKER_SECRET: BROKER },
  });
  try {
    const repos = ["clankerlabs/hq"];
    const read = (cap: string) =>
      fetch(`${s.url}/broker/connections`, {
        headers: {
          authorization: `Bearer ${cap}`,
          "x-factory-subject": "github:1001",
          "x-factory-repos": repos.join(","),
        },
      });
    assert.equal(
      (await read(engineCapability(BROKER, "github:1001", repos, 0))).status,
      401,
      "an epoch-0 capability no longer opens it",
    );
    assert.notEqual(
      (await read(engineCapability(BROKER, "github:1001", repos, 1))).status,
      401,
      "an epoch-1 capability without an expiry proof opens it while the server does not require one: a pod already running at that epoch keeps working",
    );
    const proof = await brokerExpiry(
      BROKER,
      "github:1001",
      repos,
      1,
      Math.floor(Date.now() / 1000) + 86400,
    );
    const withProof = await fetch(`${s.url}/broker/connections`, {
      headers: {
        authorization: `Bearer ${engineCapability(BROKER, "github:1001", repos, 1)}`,
        "x-factory-subject": "github:1001",
        "x-factory-repos": repos.join(","),
        "x-factory-expiry": proof,
      },
    });
    assert.notEqual(
      withProof.status,
      401,
      "an epoch-1 capability with its proof does",
    );
    const lapsed = await fetch(`${s.url}/broker/connections`, {
      headers: {
        authorization: `Bearer ${engineCapability(BROKER, "github:1001", repos, 1)}`,
        "x-factory-subject": "github:1001",
        "x-factory-repos": repos.join(","),
        "x-factory-expiry": await brokerExpiry(
          BROKER,
          "github:1001",
          repos,
          1,
          Math.floor(Date.now() / 1000) - 5,
        ),
      },
    });
    assert.equal(
      lapsed.status,
      401,
      "a proof that is present is checked at every epoch, and one that has ended is refused",
    );
  } finally {
    await s.stop();
    s.cleanup();
  }
  const bad = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_BROKER_EPOCH: "soon",
    },
    secrets: { GATEWAY_BROKER_SECRET: BROKER },
  });
  try {
    const repos = ["clankerlabs/hq"];
    const r = await fetch(`${bad.url}/broker/connections`, {
      headers: {
        authorization: `Bearer ${engineCapability(BROKER, "github:1001", repos, 0)}`,
        "x-factory-subject": "github:1001",
        "x-factory-repos": repos.join(","),
      },
    });
    assert.equal(
      r.status,
      500,
      "a typo in the epoch must not keep old capabilities alive",
    );
  } finally {
    await bad.stop();
    bad.cleanup();
  }
});

test("requiring an expiry is its own setting, apart from the epoch", async () => {
  assert.equal(requiresExpiry({}), false);
  assert.equal(requiresExpiry({ GATEWAY_BROKER_REQUIRE_EXPIRY: "" }), false);
  assert.equal(
    requiresExpiry({ GATEWAY_BROKER_REQUIRE_EXPIRY: "false" }),
    false,
  );
  assert.equal(requiresExpiry({ GATEWAY_BROKER_REQUIRE_EXPIRY: "0" }), false);
  assert.equal(requiresExpiry({ GATEWAY_BROKER_REQUIRE_EXPIRY: "true" }), true);
  assert.equal(requiresExpiry({ GATEWAY_BROKER_REQUIRE_EXPIRY: "1" }), true);
  const repos = ["clankerlabs/hq"];
  for (const epoch of ["0", "2"]) {
    const s = await testServer({
      github: {
        GATEWAY_GITHUB_API: gh.url,
        GATEWAY_GITHUB_URL: gh.url,
        GATEWAY_GITHUB_USERS: "octocat",
        GATEWAY_BROKER_EPOCH: epoch,
        GATEWAY_BROKER_REQUIRE_EXPIRY: "true",
      },
      secrets: { GATEWAY_BROKER_SECRET: BROKER },
    });
    try {
      const n = Number(epoch);
      const read = async (proof: null | string) =>
        fetch(`${s.url}/broker/connections`, {
          headers: {
            authorization: `Bearer ${engineCapability(BROKER, "github:1001", repos, n)}`,
            "x-factory-subject": "github:1001",
            "x-factory-repos": repos.join(","),
            ...(proof ? { "x-factory-expiry": proof } : {}),
          },
        });
      const none = await read(null);
      assert.equal(
        none.status,
        401,
        `epoch ${epoch}: no proof is refused when it is required`,
      );
      assert.equal(none.headers.get("x-factory-broker-stage"), "expired");
      const live = await brokerExpiry(
        BROKER,
        "github:1001",
        repos,
        n,
        Math.floor(Date.now() / 1000) + 86400,
      );
      assert.notEqual(
        (await read(live)).status,
        401,
        `epoch ${epoch}: a live proof is accepted`,
      );
    } finally {
      await s.stop();
      s.cleanup();
    }
  }
});
