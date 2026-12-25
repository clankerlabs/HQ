// Running a workflow at a connected service from the chat (src/workflows.js): the
// `clanker-chat` connection (app-only: its own consent, never handed to a pod),
// the workflow list, the run and its announcement in the conversation as the
// person, every refusal mapped to a short gateway error, the per-person limit,
// and the token nowhere in an answer or a log line. The service is a fake
// that speaks the same OAuth discovery, token endpoint and REST routes (`GET
// /api/v1/workflows/definitions`, `POST /api/v1/workflows/:slug/launch`, its
// `{error: {code, message}}` envelope).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { testServer, fakeGithub, sleep, tmp, waitFor } from "./helpers.mjs";
import { pickWorkspace, messageName, inputSummary, RUN_LIMIT } from "../src/workflows.js";

const USERS = { ghp_octo: { login: "OctoCat", id: 1001 }, ghp_hubot: { login: "hubot", id: 1002 }, ghp_mona: { login: "mona", id: 1003 }, ghp_ada: { login: "ada", id: 1004 }, ghp_bea: { login: "bea", id: 1005 }, ghp_cy: { login: "cy", id: 1006 }, ghp_dee: { login: "dee", id: 1007 }, ghp_eli: { login: "eli", id: 1008 } };
const BROKER_SECRET = "a-broker-secret-of-at-least-32-characters!";
const CONNECT_KEY = randomBytes(32).toString("hex");
const PUBLIC_ORIGIN = "https://api.clanker.test";
const APP_ORIGIN = "https://app.clanker.test";
const CE_APP = "https://app.ce.test";
const b64u = (b) => Buffer.from(b).toString("base64url");
const WS = "chatrun";

let gh;
let ce;
let srv;
let dir;
let octo;
let hubot;
let mona;
let ada;
let bea;
let cy;
let dee;
let eli;

async function fakeCe() {
  const codes = new Map();
  const live = new Set(); // access tokens accepted
  const calls = []; // every API call: {method, url, bearer, workspace, body}
  const exchanges = [];
  const state = { listStatus: 200, launchStatus: 201, launchBody: null, launchCode: null, workflows: null };
  let n = 0;
  let c = 0;
  let base = "";
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, body, type = "application/json", headers = {}) => {
        res.writeHead(status, { "content-type": type, ...headers });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      if (req.method === "GET" && req.url === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${base}/mcp/`, authorization_servers: [`${base}/as`] });
      if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server/as") {
        return send(200, {
          issuer: `${base}/as`,
          authorization_endpoint: `${base}/as/authorize`,
          token_endpoint: `${base}/as/token`,
          revocation_endpoint: `${base}/as/revoke`,
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
        });
      }
      if (req.method === "POST" && req.url === "/as/token") {
        const form = Object.fromEntries(new URLSearchParams(raw));
        exchanges.push(form);
        if (form.grant_type === "authorization_code") {
          const k = codes.get(form.code);
          if (!k || k.used || b64u(createHash("sha256").update(form.code_verifier ?? "").digest()) !== k.challenge) return send(400, { error: "invalid_grant" });
          k.used = true;
        } else if (form.grant_type !== "refresh_token") return send(400, { error: "unsupported_grant_type" });
        const access = `cetok-${++n}-secret`;
        live.add(access);
        return send(200, { access_token: access, token_type: "bearer", expires_in: state.expiresIn ?? 3600, refresh_token: `cert-${n}` });
      }
      if (req.method === "POST" && req.url === "/as/revoke") return send(200, {});
      if (req.method === "POST" && req.url === "/mint") {
        const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        if (!live.has(bearer)) return send(401, { error: { code: "UNAUTHORIZED" } });
        return send(201, { key: "ck_pod_1" });
      }
      if (req.url.startsWith("/api/v1/")) {
        const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        calls.push({ method: req.method, url: req.url, bearer, workspace: req.headers["x-workspace-id"] ?? null, body: raw ? JSON.parse(raw) : null });
        if (!live.has(bearer)) return send(401, { error: { code: "UNAUTHORIZED", message: "no" } });
        if (req.method === "GET" && req.url === "/api/v1/workflows/definitions") {
          if (state.listStatus !== 200) return send(state.listStatus, { error: { code: state.listCode ?? "FORBIDDEN", message: "SECRET-SERVICE-TEXT" } });
          return send(200, {
            workflows: state.workflows ?? [
              {
                id: "ws:pr-review",
                slug: "pr-review",
                name: "PR review",
                description: "Review a pull request\u0007 and post notes",
                category: "dev",
                inputSchema: { type: "object", properties: { url: { type: "string", description: "The pull request" }, deep: { type: "boolean" } }, required: ["url"] },
                triggers: [],
              },
              { id: "ws:nightly", slug: "nightly", name: "Nightly", description: "", category: "general", inputSchema: null },
              { id: "x", slug: "../bad", name: "dropped" },
            ],
            count: 2,
          });
        }
        const m = /^\/api\/v1\/workflows\/([^/]+)\/launch$/.exec(req.url);
        if (req.method === "POST" && m) {
          if (state.launchStatus >= 400) return send(state.launchStatus, { error: { code: state.launchCode ?? "FORBIDDEN", message: "SECRET-SERVICE-TEXT" } });
          return send(201, state.launchBody ?? { runId: `run-${calls.length}`, workflowId: m[1], status: "started" });
        }
      }
      send(404, { error: { code: "NOT_FOUND", message: "nope" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    calls,
    exchanges,
    state,
    issueCode(challenge) {
      const code = `code-${++c}`;
      codes.set(code, { challenge, used: false });
      return code;
    },
    // The service forgets every token it issued (a grant revoked there).
    forget: () => live.clear(),
    close: () => new Promise((r) => server.close(r)),
  };
}

const servers = (base) =>
  JSON.stringify([
    { name: "clanker", label: "Clanker", url: `${base}/mcp/`, scopes: ["apikey:pod"], mintUrl: `${base}/mint`, revokeUrl: `${base}/keys/pod` },
    // app-only: the same server, its own name, scopes and consent; a mint URL it names is ignored
    { name: "clanker-chat", label: "Workspace", url: `${base}/mcp/`, scopes: ["library:read", "workflow:run", "offline_access"], appOnly: true, appUrl: CE_APP, mintUrl: `${base}/mint` },
  ]);

async function api(method, p, { token = "", body, raw = false, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(srv.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await r.text();
  seen.push(text);
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain */
  }
  return { status: r.status, location: r.headers.get("location"), retryAfter: r.headers.get("retry-after"), data: raw ? text : data };
}
const seen = []; // every answer body this suite read: the token must be in none
const signIn = async (githubToken, agent) => (await api("POST", "/auth/token", { body: { github_token: githubToken, agent } })).data;
const wf = (p) => `/w/${WS}/connect/clanker-chat/workflows${p}`;

// The consent: start, then "approve" at the issuer and let the browser come back.
async function connect(token, name = "clanker-chat") {
  const start = await api("POST", `/connect/${name}/start`, { token });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const u = new URL(start.data.url);
  if (name === "clanker-chat") {
    assert.equal(u.searchParams.get("scope"), "library:read workflow:run offline_access");
    assert.equal(u.searchParams.get("client_id"), `${PUBLIC_ORIGIN}/connect/clanker-chat/client.json`, "its own client, apart from the pod's");
  }
  const code = ce.issueCode(u.searchParams.get("code_challenge"));
  // The browser's hop to the app, then the app's own signed-in call that completes it.
  const q = { code, state: u.searchParams.get("state") };
  const hop = await api("GET", `/connect/${name}/callback?${new URLSearchParams(q)}`);
  assert.equal(new URL(hop.location).origin + new URL(hop.location).pathname, `${APP_ORIGIN}/connect/${name}/callback`);
  const back = await api("POST", `/connect/${name}/callback`, { token, body: q });
  assert.equal(back.data.location, `${APP_ORIGIN}/settings?connected=${name}`);
}

function capability(subject, repos) {
  const canonical = [...new Set(repos.map((r) => r.toLowerCase()))].sort();
  const key = createHmac("sha256", BROKER_SECRET).update("factory-git-broker").digest("hex");
  return createHmac("sha256", key).update(`pod-repos-v1\n${subject}\n${canonical.join(",")}`).digest("hex");
}
async function brokerRead(subject = "github:1001") {
  const repos = ["clankerlabs/hq"];
  const r = await fetch(`${srv.url}/broker/connections`, { headers: { authorization: `Bearer ${capability(subject, repos)}`, "x-factory-subject": subject, "x-factory-repos": repos.join(",") } });
  return r.json();
}

before(async () => {
  gh = await fakeGithub({ users: USERS });
  ce = await fakeCe();
  dir = tmp("cb-chatrun-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, CONNECT_KEY + "\n", { mode: 0o600 });
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat,hubot,mona,ada,bea,cy,dee,eli",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      GATEWAY_APP_ORIGIN: APP_ORIGIN,
      GATEWAY_CONNECT_SERVERS: servers(ce.url),
    },
    secrets: { GATEWAY_BROKER_SECRET: BROKER_SECRET, GATEWAY_CONNECT_KEY_FILE: keyFile },
  });
  octo = (await signIn("ghp_octo")).token;
  hubot = (await signIn("ghp_hubot")).token;
  mona = (await signIn("ghp_mona")).token;
  ada = (await signIn("ghp_ada")).token;
  bea = (await signIn("ghp_bea")).token;
  cy = (await signIn("ghp_cy")).token;
  dee = (await signIn("ghp_dee")).token;
  eli = (await signIn("ghp_eli")).token;
  // A run is announced on the workspace's board. hubot makes it (and so manages it); the others are on it.
  const made = await api("POST", "/b", { token: hubot, body: { name: WS } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  await ce?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("pure helpers: the workspace is the grant's (first, or one named in the set), a message name carries no mention or link markup, the input schema is summarised", () => {
  const set = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  assert.deepEqual(pickWorkspace(set, undefined), { id: "a" });
  assert.deepEqual(pickWorkspace(set, "b"), { id: "b" });
  assert.deepEqual(pickWorkspace(set, "c"), { error: true });
  assert.deepEqual(pickWorkspace(set, ["a"]), { error: true });
  assert.deepEqual(pickWorkspace([], undefined), { id: null });
  assert.deepEqual(pickWorkspace([], "a"), { error: true }, "a grant that lists none cannot be told a workspace");
  assert.equal(messageName("Review @alice.pod [x](http://evil) `now`\n", "s"), "Review alice.pod xhttp://evil now");
  assert.equal(messageName("@@", "pr-review"), "pr-review");
  assert.equal(inputSummary(null), null);
  assert.equal(inputSummary({ type: "object", properties: {} }), null);
  assert.deepEqual(inputSummary({ properties: { a: { type: "string", description: "A" }, b: { type: ["number", "null"] } }, required: ["a"] }), {
    fields: [
      { name: "a", type: "string", description: "A", required: true },
      { name: "b", type: "number|null", description: "", required: false },
    ],
  });
});

test("GET /connect lists clanker-chat flagged app-only; not connected, the list and the run say 409 with a connect hint", async () => {
  const list = await api("GET", "/connect", { token: octo });
  assert.deepEqual(list.data.servers.find((s) => s.name === "clanker-chat"), { name: "clanker-chat", label: "Workspace", service: "Workspace", host: "127.0.0.1", purpose: "app", appOnly: true, connected: false });
  // One service, two permissions: the pod's key carries the service's own display name too, so the app shows one card.
  assert.deepEqual(
    list.data.servers.filter((s) => ["clanker", "clanker-chat"].includes(s.name)).map((s) => [s.name, s.service, s.purpose]),
    [["clanker", "Workspace", "agents"], ["clanker-chat", "Workspace", "app"]],
  );
  assert.equal(list.data.servers.find((s) => s.name === "clanker").appOnly, undefined);
  const r = await api("GET", wf(""), { token: octo });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "not_connected");
  assert.deepEqual(r.data.connect, { name: "clanker-chat", label: "Workspace", start: "/connect/clanker-chat/start" });
  const run = await api("POST", wf("/pr-review/run"), { token: octo, body: { channel: "c1" } });
  assert.equal(run.status, 409);
  assert.equal(ce.calls.length, 0, "nothing was sent anywhere");
  // unauthenticated: the gate answers first
  assert.equal((await api("GET", wf(""))).status, 401);
});

test("connected: the consent is its own client (scopes library:read workflow:run offline_access), the OAuth token is stored and listed as connected", async () => {
  await connect(octo);
  const x = ce.exchanges.at(-1);
  assert.equal(x.client_id, `${PUBLIC_ORIGIN}/connect/clanker-chat/client.json`);
  assert.equal(x.redirect_uri, `${PUBLIC_ORIGIN}/connect/clanker-chat/callback`);
  const doc = await api("GET", "/connect/clanker-chat/client.json");
  assert.equal(doc.data.scope, "library:read workflow:run offline_access");
  const row = (await api("GET", "/connect", { token: octo })).data.servers.find((s) => s.name === "clanker-chat");
  assert.equal(row.connected, true);
  assert.equal(row.appOnly, true);
});

test("the pod broker never returns clanker-chat, whatever is connected; a connected pod credential is still returned", async () => {
  assert.deepEqual((await brokerRead()).connections, [], "the app-only connection is not a pod's");
  await connect(octo, "clanker"); // the pod's own, minted: this one IS handed out
  const after = await brokerRead();
  assert.deepEqual(after.connections, [{ name: "clanker", value: "ck_pod_1" }]);
  assert.ok(!JSON.stringify(after).includes("cetok-"));
});

test("the workflow list: the person's workflows, shaped and capped (a bad slug dropped, control characters out); the token is the bearer, no workspace is named when the grant lists none", async () => {
  const r = await api("GET", wf(""), { token: octo });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.workspace, null);
  assert.deepEqual(r.data.workspaces, []);
  assert.deepEqual(r.data.workflows, [
    {
      slug: "pr-review",
      name: "PR review",
      description: "Review a pull request and post notes",
      category: "dev",
      input: { fields: [{ name: "url", type: "string", description: "The pull request", required: true }, { name: "deep", type: "boolean", description: "", required: false }] },
    },
    { slug: "nightly", name: "Nightly", description: "", category: "general", input: null },
  ]);
  const call = ce.calls.at(-1);
  assert.equal(call.method, "GET");
  assert.equal(call.url, "/api/v1/workflows/definitions");
  assert.match(call.bearer, /^cetok-\d+-secret$/);
  assert.equal(call.workspace, null);
  // a workspace the grant does not list is refused before anything is sent
  const n = ce.calls.length;
  assert.equal((await api("GET", wf("?workspace=ws_9"), { token: octo })).data.code, "bad_workspace");
  assert.equal(ce.calls.length, n);
  // another person has no connection of their own: the first person's is not theirs
  assert.equal((await api("GET", wf(""), { token: hubot })).status, 409);
});

test("run: started with the person's connection, announced in the channel as them (the link built from the connection's app URL), the answer is {runId, url, posted}; a thread keeps it in the thread", async () => {
  const ch = { id: "dev" }; // a board channel: it appears with its first post
  const r = await api("POST", wf("/pr-review/run"), { token: octo, body: { input: { url: "https://github.com/a/b/pull/1" }, channel: ch.id, name: "PR review @hubot" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.runId, /^run-\d+$/);
  assert.equal(r.data.url, `${CE_APP}/workflows/runs/${r.data.runId}`);
  assert.equal(r.data.posted, true);
  const launch = ce.calls.at(-1);
  assert.equal(launch.method, "POST");
  assert.equal(launch.url, "/api/v1/workflows/pr-review/launch");
  assert.deepEqual(launch.body, { inputs: { url: "https://github.com/a/b/pull/1" } });
  const hist = (await api("GET", `/b/${WS}/messages?channel=${ch.id}`, { token: octo })).data.messages;
  const msg = hist.find((m) => m.text.startsWith("Started"));
  assert.equal(msg.by.actor, "gateway:user:octocat", "posted as the person, in person");
  assert.equal(msg.text, `Started PR review hubot on Workspace: [view the run](${r.data.url})`);
  assert.equal(r.data.message.id, msg.id);
  assert.doesNotMatch(msg.text, /@/, "a name from the workflow never mentions (and so never sets off) anyone");
  // in a thread
  const t = await api("POST", wf("/nightly/run"), { token: octo, body: { channel: ch.id, threadId: msg.id } });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  const thread = (await api("GET", `/b/${WS}/messages/${msg.id}`, { token: octo })).data.replies;
  assert.ok(thread.some((m) => m.re === msg.id && m.text.startsWith("Started nightly")), JSON.stringify(thread));
  // an input that is not an object, an oversized one, a channel of nobody's: refused before the service is asked
  const n = ce.calls.length;
  assert.equal((await api("POST", wf("/nightly/run"), { token: octo, body: { channel: ch.id, input: "text" } })).data.code, "bad_input");
  assert.equal((await api("POST", wf("/nightly/run"), { token: octo, body: { channel: ch.id, input: { x: "y".repeat(20000) } } })).status, 413);
  assert.equal((await api("POST", wf("/nightly/run"), { token: octo, body: { channel: "Not A Channel" } })).data.code, "bad_channel");
  assert.equal((await api("POST", wf("/nightly/run"), { token: octo, body: {} })).data.code, "bad_channel");
  // a workspace with no board of its name has nowhere to announce a run
  assert.equal((await api("POST", `/w/noboard/connect/clanker-chat/workflows/nightly/run`, { token: octo, body: { channel: "dev" } })).status, 404);
  assert.equal((await api("POST", wf("/../x/run"), { token: octo, body: { channel: ch.id } })).status >= 400, true);
  assert.equal(ce.calls.length, n, "no run was started by any of them");
});

test("a channel closed to the person is refused before the run starts", async () => {
  // hubot, who manages the board, keeps `private/` to himself.
  const closed = await api("POST", `/b/${WS}/grants/batch`, {
    token: hubot,
    body: { grants: [{ principals: [{ kind: "user", userId: "hubot" }], can: { "private/": "all" } }, { principals: [{ kind: "everyone" }], can: { "private/": [] } }] },
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const n = ce.calls.length;
  const r = await api("POST", wf("/nightly/run"), { token: octo, body: { channel: "private/plans" } });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal(r.data.code, "not_allowed");
  assert.equal(ce.calls.length, n);
});

test("an agent's token never runs a workflow as its owner", async () => {
  const agent = (await signIn("ghp_octo", "claude-1")).token;
  const r = await api("GET", wf(""), { token: agent });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "person_only");
});

test("the service's answers become short gateway errors, its own text never repeated", async () => {
  const ch = { id: "errors" };
  const run = () => api("POST", wf("/pr-review/run"), { token: octo, body: { channel: ch.id } });
  ce.state.launchStatus = 403;
  const forbidden = await run();
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, "scope_missing");
  assert.equal(forbidden.data.connect.start, "/connect/clanker-chat/start", "a hint to connect again");
  // A 402 is nothing a team under an agreement should see: a short refusal, no subscription or credit wording, the code kept beside it.
  ce.state.launchStatus = 402;
  ce.state.launchCode = "SUBSCRIPTION_REQUIRED";
  const paid = await run();
  assert.equal(paid.status, 403);
  assert.equal(paid.data.code, "upstream_refused");
  assert.equal(paid.data.upstream, "SUBSCRIPTION_REQUIRED");
  assert.ok(!/subscription|credit/i.test(paid.data.detail), paid.data.detail);
  ce.state.launchCode = null;
  ce.state.launchStatus = 404;
  assert.equal((await run()).data.code, "workflow_not_found");
  ce.state.launchStatus = 400;
  assert.equal((await run()).data.code, "invalid_input");
  ce.state.launchStatus = 503;
  const down = await run();
  assert.equal(down.status, 502);
  assert.equal(down.data.code, "upstream_unavailable");
  ce.state.launchStatus = 201;
  ce.state.launchBody = { runId: "bad run id!" };
  assert.equal((await run()).data.code, "bad_upstream");
  ce.state.launchBody = null;
  ce.state.listStatus = 403;
  assert.equal((await api("GET", wf(""), { token: octo })).data.code, "scope_missing");
  ce.state.listStatus = 200;
  assert.ok(!seen.join("").includes("SECRET-SERVICE-TEXT"), "no text of the service's is passed on");
});

test("a token the service no longer accepts (revoked there) is a 409 not_connected, revoked; one about to expire is refreshed first, the new token the bearer", async () => {
  await connect(mona);
  assert.equal((await api("GET", wf(""), { token: mona })).status, 200);
  ce.forget();
  const r = await api("GET", wf(""), { token: mona });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "not_connected");
  assert.equal(r.data.reason, "revoked");
  assert.equal(r.data.connect.start, "/connect/clanker-chat/start");
  // a connection whose token expires within minutes is refreshed (the stored refresh token, the URL client id) before use
  ce.state.expiresIn = 30;
  await connect(mona);
  ce.state.expiresIn = 3600;
  const before = ce.exchanges.length;
  const ok = await api("GET", wf(""), { token: mona });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const refresh = ce.exchanges.slice(before).find((x) => x.grant_type === "refresh_token");
  assert.ok(refresh, "the refresh grant was used");
  assert.equal(refresh.client_id, `${PUBLIC_ORIGIN}/connect/clanker-chat/client.json`);
  assert.equal(ce.calls.at(-1).bearer, `cetok-${ce.exchanges.length}-secret`, "the refreshed token is the bearer");
});

test("DELETE /connect/clanker-chat forgets it and revokes at the issuer's endpoint; the list is 409 again", async () => {
  const gone = await api("DELETE", "/connect/clanker-chat", { token: mona });
  assert.equal(gone.status, 204);
  assert.equal((await api("GET", wf(""), { token: mona })).status, 409);
});

test("access not granted (403 ACCESS_REQUIRED / ORG_MEMBERSHIP_REQUIRED) is access_required, not scope_missing: no connect hint, no subscription wording, and the connection is cleared", async () => {
  const ch = { id: "access" };
  for (const code of ["ACCESS_REQUIRED", "ORG_MEMBERSHIP_REQUIRED"]) {
    await connect(mona);
    assert.equal((await api("GET", wf(""), { token: mona })).status, 200);
    ce.state.launchStatus = 403;
    ce.state.launchCode = code;
    const r = await api("POST", wf("/pr-review/run"), { token: mona, body: { channel: ch.id } });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, "access_required", code);
    assert.equal(r.data.upstream, code);
    assert.equal(r.data.connect, undefined, "reconnecting cannot help: no hint to");
    assert.ok(!/subscription|credit/i.test(r.data.detail), r.data.detail);
    assert.ok(!JSON.stringify(r.data).includes("SECRET-SERVICE-TEXT"));
    ce.state.launchStatus = 201;
    ce.state.launchCode = null;
    // the service no longer honours the connection: it is cleared, the person is plainly not connected
    const after = await api("GET", wf(""), { token: mona });
    assert.equal(after.status, 409);
    assert.equal(after.data.code, "not_connected");
    const row = (await api("GET", "/connect", { token: mona })).data.servers.find((x) => x.name === "clanker-chat");
    assert.equal(row.connected, false);
    assert.equal(row.access, "refused", "the list says the service refused, for a day");
  }
  // the list refused the same way
  await connect(mona);
  ce.state.listStatus = 403;
  ce.state.listCode = "ACCESS_REQUIRED";
  assert.equal((await api("GET", wf(""), { token: mona })).data.code, "access_required");
  ce.state.listStatus = 200;
  ce.state.listCode = null;
  // any other 403 is still a scope problem and keeps the connection
  await connect(mona);
  ce.state.launchStatus = 403;
  ce.state.launchCode = "FORBIDDEN";
  assert.equal((await api("POST", wf("/pr-review/run"), { token: mona, body: { channel: ch.id } })).data.code, "scope_missing");
  ce.state.launchStatus = 201;
  ce.state.launchCode = null;
  assert.equal((await api("GET", wf(""), { token: mona })).status, 200, "kept");
  await api("DELETE", "/connect/clanker-chat", { token: mona });
});

test("per-person limit: RUN_LIMIT runs in the window, then 429 with retry-after and no call to the service; another person is unaffected", async () => {
  await connect(hubot);
  const ch = { id: "limit" };
  let started = 0;
  for (let i = 0; i < RUN_LIMIT; i++) {
    const r = await api("POST", wf("/nightly/run"), { token: hubot, body: { channel: ch.id } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    started++;
  }
  const n = ce.calls.length;
  const over = await api("POST", wf("/nightly/run"), { token: hubot, body: { channel: ch.id } });
  assert.equal(over.status, 429);
  assert.equal(over.data.code, "rate_limited");
  assert.ok(Number(over.retryAfter) >= 1);
  assert.equal(ce.calls.length, n);
  assert.equal(started, RUN_LIMIT);
  await connect(octo); // the service forgot octocat's token above
  const other = { id: "other" };
  assert.equal((await api("POST", wf("/nightly/run"), { token: octo, body: { channel: other.id } })).status, 201);
});

test("the token is in no answer and no log line; every audit line names the outcome and no value", () => {
  const all = seen.join("\n");
  assert.ok(!/cetok-\d+-secret/.test(all), "no answer carries a token");
  assert.ok(!/cetok-\d+-secret/.test(srv.log), "no log line carries a token");
  assert.ok(!/cert-\d+/.test(srv.log));
  const lines = srv.log.split("\n").filter((l) => l.startsWith('{"chat_run":'));
  assert.ok(lines.length > 5);
  for (const l of lines) {
    const o = JSON.parse(l);
    assert.equal(o.chat_run, "clanker-chat");
    assert.ok(o.login && o.outcome);
  }
  assert.ok(lines.some((l) => JSON.parse(l).outcome === "started"));
  assert.ok(lines.some((l) => JSON.parse(l).outcome === "rate_limited"));
});

test("12 a run that fails to start does not spend the person's budget; runs asked for together are counted once each", async () => {
  await connect(mona);
  // The service refuses every launch (the connection lacks a scope): none of them was a run.
  ce.state.launchStatus = 403;
  ce.state.launchCode = "FORBIDDEN";
  for (let i = 0; i < RUN_LIMIT + 3; i++) {
    const r = await api("POST", wf("/nightly/run"), { token: mona, body: { channel: "budget" } });
    assert.equal(r.data.code, "scope_missing", `refusal ${i}: ${JSON.stringify(r.data)}`);
  }
  ce.state.launchStatus = 201;
  ce.state.launchCode = null;
  assert.equal((await api("POST", wf("/nightly/run"), { token: mona, body: { channel: "budget" } })).status, 201, "the budget is whole: refused launches cost nothing");
  // Asked for together, the budget still holds: one run left over the limit minus the one just made.
  const together = await Promise.all(Array.from({ length: RUN_LIMIT + 5 }, () => api("POST", wf("/nightly/run"), { token: mona, body: { channel: "budget" } })));
  assert.equal(together.filter((r) => r.status === 201).length, RUN_LIMIT - 1);
  assert.ok(together.filter((r) => r.status !== 201).every((r) => r.status === 429));
});

// ---- 26: the run request carries an Idempotency-Key ---------------------------------------------

const launches = () => ce.calls.filter((c) => c.method === "POST" && /\/launch$/.test(c.url)).length;
const runKey = (key, token = ada, slug = "nightly", channel = "idem") => api("POST", wf(`/${slug}/run`), { token, body: { channel }, headers: { "idempotency-key": key } });

test("26 a repeat with the same key and caller returns the FIRST run: one launch, one announcement, one rate hit", async () => {
  await connect(ada);
  const before = launches();
  const first = await runKey("tap-1");
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.posted, true);
  // A double tap and a retry after a lost answer, more times than the limit allows runs.
  for (let i = 0; i < RUN_LIMIT + 2; i++) {
    const again = await runKey("tap-1");
    assert.equal(again.status, 201, `repeat ${i}: ${JSON.stringify(again.data)}`);
    assert.deepEqual(again.data, first.data, "the first run's result, run id and message");
    assert.equal(again.data.runId, first.data.runId);
  }
  assert.equal(launches(), before + 1, "no second run was launched");
  const hist = (await api("GET", `/b/${WS}/messages?channel=idem`, { token: ada })).data.messages.filter((m) => m.text.startsWith("Started"));
  assert.equal(hist.length, 1, "announced once");
  // The repeats spent no rate hit: the budget has all but one run left.
  let more = 0;
  for (let i = 0; i < RUN_LIMIT; i++) {
    const r = await runKey(`other-${i}`);
    if (r.status === 201) more++;
    else assert.equal(r.status, 429);
  }
  assert.equal(more, RUN_LIMIT - 1, "one hit was spent in all, by the first run");
});

test("26 another key, no key, another workflow and another caller each start their own run", async () => {
  await connect(bea);
  const k = "scope-1";
  const a = await runKey(k, bea, "nightly", "idem2");
  const n = launches();
  assert.equal(a.status, 201, JSON.stringify(a.data));
  const sameAgain = await runKey(k, bea, "nightly", "idem2");
  assert.equal(sameAgain.data.runId, a.data.runId);
  const otherWf = await runKey(k, bea, "pr-review", "idem2");
  const noKey = await api("POST", wf("/nightly/run"), { token: bea, body: { channel: "idem2" } });
  const otherKey = await runKey("scope-2", bea, "nightly", "idem2");
  await connect(cy);
  const otherCaller = await runKey(k, cy, "nightly", "idem2");
  for (const r of [otherWf, noKey, otherKey, otherCaller]) assert.equal(r.status, 201, JSON.stringify(r.data));
  const ids = [a, otherWf, noKey, otherKey, otherCaller].map((r) => r.data.runId);
  assert.equal(new Set(ids).size, 5, `five runs: ${ids}`);
  assert.equal(launches(), n + 4);
});

test("26 a launch that failed keeps no key: the retry with the same key runs", async () => {
  await connect(dee);
  ce.state.launchStatus = 403;
  ce.state.launchCode = "FORBIDDEN";
  const n = launches();
  const refused = await runKey("retry-1", dee, "nightly", "idem3");
  assert.equal(refused.data.code, "scope_missing");
  ce.state.launchStatus = 201;
  ce.state.launchCode = null;
  const retry = await runKey("retry-1", dee, "nightly", "idem3");
  assert.equal(retry.status, 201, JSON.stringify(retry.data));
  assert.equal(launches(), n + 2, "the refused launch and the retry that ran");
  assert.deepEqual((await runKey("retry-1", dee, "nightly", "idem3")).data, retry.data, "and now the key holds the run");
  // A refusal before any launch (a channel that is not allowed) keeps nothing either.
  const bad = await api("POST", wf("/nightly/run"), { token: dee, body: { channel: "Not A Channel" }, headers: { "idempotency-key": "retry-2" } });
  assert.equal(bad.data.code, "bad_channel");
  assert.equal((await runKey("retry-2", dee, "nightly", "idem3")).status, 201);
});

test("26 two requests with one key at once start one run; the other waits or replays", async () => {
  await connect(eli);
  const n = launches();
  const both = await Promise.all([runKey("race-1", eli, "nightly", "idem4"), runKey("race-1", eli, "nightly", "idem4"), runKey("race-1", eli, "nightly", "idem4")]);
  assert.equal(launches(), n + 1);
  assert.ok(both.every((r) => r.status === 201 || r.status === 409), both.map((r) => r.status).join());
  assert.ok(both.some((r) => r.status === 201));
  for (const r of both.filter((x) => x.status === 409)) assert.equal(r.data.code, "in_progress");
  const later = await runKey("race-1", eli, "nightly", "idem4");
  assert.equal(later.status, 201);
  assert.equal(later.data.runId, both.find((r) => r.status === 201).data.runId);
});

test("26 a key that is not visible ASCII of at most 128 characters is refused before anything starts", async () => {
  await connect(eli);
  const n = launches();
  for (const key of ["x".repeat(129), "has space", "tab\there", "ünï"]) {
    const r = await api("POST", wf("/nightly/run"), { token: eli, body: { channel: "idem5" }, headers: { "idempotency-key": key } });
    assert.equal(r.status, 400, key);
    assert.equal(r.data.code, "bad_idempotency_key");
  }
  assert.equal(launches(), n);
});

test("an announcement the board cannot take is posted:false beside the run, never a thrown launch", async () => {
  const { announceRun } = await import("../src/workflows.js");
  const refused = await announceRun(async () => new Response("{}", { status: 503 }), { channel: "a", text: "t", id: "run-1" });
  assert.deepEqual(refused, { posted: false, status: 503, message: null });
  const unreachable = await announceRun(async () => {
    throw new Error("the board is gone");
  }, { channel: "a", text: "t", id: "run-1" });
  assert.deepEqual(unreachable, { posted: false, status: 502, message: null });
  const taken = await announceRun(async () => Response.json({ message: { id: 7 } }, { status: 201 }), { channel: "a", text: "t", id: "run-1" });
  assert.deepEqual(taken, { posted: true, status: 201, message: { id: 7 } });
  const unreadable = await announceRun(async () => new Response("not json", { status: 201 }), { channel: "a", text: "t", id: "run-1" });
  assert.deepEqual(unreadable, { posted: true, status: 201, message: null });
});

test("GET /broker/asked: how long ago the person wrote to an agent of theirs, on any board, and of nobody else's words", async () => {
  const repos = ["clankerlabs/hq"];
  const asked = async (subject = "github:1001") => {
    const r = await fetch(`${srv.url}/broker/asked`, { headers: { authorization: `Bearer ${capability(subject, repos)}`, "x-factory-subject": subject, "x-factory-repos": repos.join(",") } });
    assert.equal(r.status, 200);
    return (await r.json()).ago_s;
  };
  assert.equal((await fetch(`${srv.url}/broker/asked`)).status, 401);
  assert.equal(await asked(), null, "never");
  const post = async (token, channel, text) => assert.equal((await api("POST", `/b/${WS}/messages`, { token, body: { channel, text } })).status, 201);
  await post(octo, "general", "good morning, and mail me at octocat/x");
  await post(hubot, "agents/octocat/pod", "somebody else's word");
  await post(hubot, "general", "@octocat/pod run the tests");
  await sleep(300);
  assert.equal(await asked(), null, "none of these is octocat writing to an agent of theirs");
  await post(octo, "agents/octocat/pod", "run the tests");
  await waitFor(async () => (await asked()) !== null, { what: "the message in the agent's channel" });
  assert.ok((await asked()) <= 2);
  assert.equal(await asked("github:1002"), null, "hubot's own answer");
  await post(hubot, "general", "hey @hubot/reviewer, look");
  await waitFor(async () => (await asked("github:1002")) !== null, { what: "the message that names the agent" });
});
