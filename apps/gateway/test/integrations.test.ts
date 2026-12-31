// The integrations (src/integrations): the person's own connection (its own consent, never handed
// to a pod), the apps, accounts, workflows and runs of an outside system read and changed with it,
// a run announced in a channel as the person, every refusal mapped to a short gateway error, the
// per-person limit, and the token nowhere in an answer or a log line. The integration is the fake of
// fake-integration.ts, which answers what a real one answers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { Json } from "@clankerlabs/common/testing";
import { standIn, sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";
import { startFakeIntegration, CONTRACT, SCOPES } from "./fake-integration.ts";
import {
  announceRun,
  inputSummary,
  messageName,
  RUN_LIMIT,
  RUN_STATUSES,
} from "../src/integrations/runs.ts";
import { connectServers } from "../src/connect/servers.ts";
import { makingOf } from "../src/integrations/team-app.ts";

const PEOPLE = ["octocat", "hubot", "mona", "ada", "bea", "cy", "dee"];
const USERS = Object.fromEntries(
  PEOPLE.map((login, i) => [`ghp_${login}`, { login, id: 1001 + i }]),
);
const BROKER_SECRET = "a-broker-secret-of-at-least-32-characters!";
const PUBLIC_ORIGIN = "https://api.clanker.test";
const APP_ORIGIN = "https://app.clanker.test";
const WS = "chatrun";
const WORKFLOWS = CONTRACT.app.id;

let gh: Awaited<ReturnType<typeof fakeGithub>>;
let fake: Awaited<ReturnType<typeof startFakeIntegration>>;
let srv: Awaited<ReturnType<typeof testServer>>;
let dir: string;
const token: Record<string, string> = {};

async function api(
  method: string,
  p: string,
  {
    token = "",
    body,
    raw = false,
    headers: extra = {},
  }: {
    token?: string;
    body?: unknown;
    raw?: boolean;
    headers?: Record<string, string>;
  } = {},
) {
  const headers = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(srv.url + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await r.text();
  seen.push(text);
  let data: Json = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain */
  }
  return {
    status: r.status,
    location: r.headers.get("location"),
    retryAfter: r.headers.get("retry-after"),
    data: raw ? text : data,
  };
}
const seen: string[] = []; // every answer body this suite read: the token must be in none
const at = (p = "") => `/integrations/tools${p}`;
let keys = 0;
const start = (who: string, body?: object, key = `key-${++keys}`) =>
  api("POST", `/w/${WS}${at("/runs")}`, {
    token: token[who],
    body: { app: WORKFLOWS, workflow: "nightly", channel: "dev", ...body },
    headers: key === null ? {} : { "idempotency-key": key },
  });
const launches = () =>
  fake.calls.filter(
    (c) => c.method === "POST" && c.path.endsWith("/workflow-runs"),
  ).length;
/** The calls made to the API since `n`, as `METHOD path under the organization`. */
const since = (n: number) =>
  fake.calls
    .slice(n)
    .map(
      (c) =>
        `${c.method} ${c.path.replace(`/organizations/${CONTRACT.context.organization}`, "")}`,
    );

// The consent: start, then "approve" at the issuer and let the browser come back.
async function connect(who: string, name = "tools") {
  const begun = await api("POST", `/connect/${name}/start`, {
    token: token[who],
  });
  assert.equal(begun.status, 200, JSON.stringify(begun.data));
  const u = new URL(begun.data.url);
  if (name === "tools") {
    assert.equal(u.searchParams.get("scope"), SCOPES.join(" "));
    assert.equal(
      u.searchParams.get("client_id"),
      `${PUBLIC_ORIGIN}/connect/tools/client.json`,
      "its own client, apart from the pods'",
    );
  }
  const q = {
    code: fake.issueCode(u.searchParams.get("code_challenge")),
    state: u.searchParams.get("state"),
  };
  const back = await api("POST", `/connect/${name}/callback`, {
    token: token[who],
    body: q,
  });
  assert.equal(
    back.data.location,
    `${APP_ORIGIN}/you/connectors?connected=${name}`,
  );
}

function capability(subject: string, repos: string[]) {
  const canonical = [...new Set(repos.map((r) => r.toLowerCase()))].sort();
  const key = createHmac("sha256", BROKER_SECRET)
    .update("factory-git-broker")
    .digest("hex");
  return createHmac("sha256", key)
    .update(`pod-repos-v1\n${subject}\n${canonical.join(",")}`)
    .digest("hex");
}
async function brokerRead(subject = "github:1001") {
  const repos = ["clankerlabs/hq"];
  const r = await fetch(`${srv.url}/broker/connections`, {
    headers: {
      authorization: `Bearer ${capability(subject, repos)}`,
      "x-factory-subject": subject,
      "x-factory-repos": repos.join(","),
    },
  });
  return r.text().then(JSON.parse);
}

before(async () => {
  gh = await fakeGithub({ users: USERS });
  fake = await startFakeIntegration();
  dir = tempDir("cb-integrations-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", {
    mode: 0o600,
  });
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: PEOPLE.join(","),
      GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      GATEWAY_APP_ORIGIN: APP_ORIGIN,
      GATEWAY_CONNECT_SERVERS: JSON.stringify([
        fake.entry(),
        {
          name: "pods",
          label: "pods",
          url: `${fake.url}/mcp/`,
          scopes: ["apikey:pod"],
          mintUrl: `${fake.url}/mint`,
          revokeUrl: null,
        },
      ]),
    },
    secrets: {
      GATEWAY_BROKER_SECRET: BROKER_SECRET,
      GATEWAY_CONNECT_KEY_FILE: keyFile,
    },
  });
  for (const login of PEOPLE)
    token[login] = (
      await api("POST", "/auth/token", {
        body: { github_token: `ghp_${login}` },
      })
    ).data.token;
  // A run is announced on the workspace's board. hubot makes it (and so manages it); the others are on it.
  const made = await api("POST", "/b", {
    token: token.hubot,
    body: { name: WS },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  await fake?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("pure helpers: a message name carries no mention or link markup, the input schema is summarised", () => {
  assert.equal(
    messageName("Review @alice.pod [x](http://evil) `now`\n", "s"),
    "Review alice.pod xhttp://evil now",
  );
  assert.equal(messageName("@@", "pr-review"), "pr-review");
  assert.equal(inputSummary(null), null);
  assert.equal(inputSummary({ type: "object", properties: {} }), null);
  assert.deepEqual(
    inputSummary({
      properties: {
        a: { type: ["string", "null"], description: "x\ny" },
        "b\u0007": {},
      },
      required: ["a"],
    }),
    {
      fields: [
        { name: "a", type: "string|null", description: "x y", required: true },
      ],
    },
  );
});

test("an integration's API address must be on the host its token is for, and it mints nothing: an entry that says otherwise is dropped", () => {
  const good = {
    name: "tools",
    label: "Tools",
    url: "https://tools.example/api",
    scopes: [],
    mintUrl: null,
    revokeUrl: null,
    api: "https://tools.example/api",
  };
  const read = (entry: Record<string, unknown>) =>
    connectServers({
      GATEWAY_CONNECT_SERVERS: JSON.stringify([{ ...good, ...entry }]),
    });
  assert.deepEqual(read({}), [good]);
  assert.deepEqual(read({ api: "https://tools.example/api/" }), [good]);
  for (const bad of [
    { api: "https://other.example/api" },
    { api: "http://tools.example/api" },
    { api: "https://tools.example/api?x=1" },
    { mintUrl: "https://tools.example/mint" },
  ])
    assert.deepEqual(read(bad), [], JSON.stringify(bad));
});

test("before connecting: GET /connect lists it for the app, and every call is a 409 with where to connect", async () => {
  const rows = (await api("GET", "/connect", { token: token.octocat })).data
    .servers;
  assert.deepEqual(
    rows.map(
      (r: {
        name: unknown;
        service: unknown;
        purpose: unknown;
        connected: unknown;
      }) => [r.name, r.service, r.purpose, r.connected],
    ),
    [
      ["tools", "Tools", "app", false],
      ["pods", "Tools", "agents", false],
    ],
  );
  for (const r of [
    await api("GET", at(), { token: token.octocat }),
    await start("octocat"),
  ]) {
    assert.equal(r.status, 409);
    assert.equal(r.data.code, "not_connected");
    assert.deepEqual(r.data.connect, {
      name: "tools",
      label: "Tools",
      start: "/connect/tools/start",
    });
  }
  assert.equal((await api("GET", at())).status, 401);
  assert.equal(
    (await api("GET", "/integrations/nothing", { token: token.octocat })).data
      .code,
    "unknown_server",
  );
  // The agents' own server is not an integration, connected or not.
  assert.equal(
    (await api("GET", "/integrations/pods", { token: token.octocat })).data
      .code,
    "unknown_server",
  );
});

test("connected: the organization, whether the person manages it, and its apps with their accounts, read with the person's token", async () => {
  await connect("octocat");
  const n = fake.calls.length;
  const r = await api("GET", at(), { token: token.octocat });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, {
    organization: { id: "ws-1", name: "slug-of-ws-1" },
    canManage: true,
    manages: false,
    apps: [
      { id: "app_workflows", name: "Workflows", accounts: [], needs: [] },
      {
        id: "app_connector.github",
        name: "GitHub",
        accounts: [{ id: "acc_github", label: "octo" }],
        needs: [
          {
            requirement: "account",
            name: "GitHub",
            shared: true,
            connected: true,
          },
        ],
      },
    ],
  });
  assert.deepEqual(since(n), ["GET /context", "GET /inventory"]);
  assert.match(fake.calls.at(-1).bearer, /^itok-\d+-secret$/);
  // Another person has no connection of their own: the first person's is not theirs.
  assert.equal((await api("GET", at(), { token: token.hubot })).status, 409);
});

test("the pod broker never returns an integration's connection; the agents' own connection it does", async () => {
  assert.deepEqual((await brokerRead()).connections, []);
  await connect("octocat", "pods");
  assert.deepEqual((await brokerRead()).connections, [
    { name: "pods", value: "ck_pod_1" },
  ]);
});

test("adding an app: found in the catalog, added, its account begun at the page the integration names, followed until it is there, then removed", async () => {
  const found = await api("GET", at("/catalog?search=noti"), {
    token: token.octocat,
  });
  assert.deepEqual(found.data, {
    entries: [
      {
        id: "notion_db",
        name: "Notion",
        description: "Connect your Notion account",
        way: "sign-in",
      },
    ],
  });
  const app = await api("POST", at("/apps"), {
    token: token.octocat,
    body: { entry: "notion_db", name: "Notion" },
  });
  assert.equal(app.status, 201);
  assert.deepEqual(app.data, {
    id: "app_connector.notion_db",
    name: "Notion",
    accounts: [],
    needs: [
      {
        requirement: "account",
        name: "Notion",
        shared: true,
        connected: false,
      },
    ],
  });
  const n = fake.calls.length;
  const begun = await api("POST", at(`/apps/${app.data.id}/accounts/account`), {
    token: token.octocat,
  });
  assert.equal(begun.status, 201, JSON.stringify(begun.data));
  assert.equal(begun.data.status, "pending");
  assert.equal(begun.data.url, `${fake.url}/finish/${begun.data.id}`);
  assert.deepEqual(
    since(n),
    [
      "GET /context",
      "GET /apps/app_connector.notion_db",
      "POST /apps/app_connector.notion_db/accounts/app/account/connections",
    ],
    "a shared account is asked for as one",
  );
  const target = { app: app.data.id, requirement: "account" };
  const how = () =>
    api("GET", at(`/connections/${begun.data.id}`), {
      token: token.octocat,
    }).then((r) => r.data);
  assert.deepEqual(
    await how(),
    begun.data,
    "an integration that names no way of connecting has its own page for it",
  );
  await fetch(begun.data.url);
  assert.deepEqual(await how(), {
    id: begun.data.id,
    status: "completed",
    app: "Notion",
    target,
    account: "me at Notion",
  });
  assert.equal(
    (
      await api("DELETE", at("/accounts/acc_notion_db"), {
        token: token.octocat,
      })
    ).status,
    204,
  );
  assert.ok(
    !(await api("GET", at(), { token: token.octocat })).data.apps.some(
      (a: { name: string }) => a.name === "Notion",
    ),
  );
  // What is not there, or is not a thing's name, reaches nothing it could change.
  assert.equal(
    (
      await api("POST", at("/apps"), {
        token: token.octocat,
        body: { entry: "nope", name: "Nope" },
      })
    ).data.code,
    "invalid_input",
  );
  assert.equal(
    (await api("POST", at("/apps"), { token: token.octocat, body: {} })).data
      .code,
    "bad_entry",
  );
  assert.equal(
    (
      await api("POST", at("/apps"), {
        token: token.octocat,
        body: { entry: "github" },
      })
    ).data.code,
    "bad_entry",
  );
  assert.equal(
    (
      await api("POST", at("/apps/app_connector.github/accounts/other"), {
        token: token.octocat,
      })
    ).status,
    404,
  );
  assert.equal(
    (await api("DELETE", at("/accounts/acc_nope"), { token: token.octocat }))
      .status,
    404,
  );
  const m = fake.calls.length;
  for (const p of [
    "/accounts/a%0ab",
    "/accounts/%E0%A4%A",
    "/nothing",
    "/accounts/a/b",
  ])
    assert.equal(
      (await api("DELETE", at(p), { token: token.octocat })).status,
      404,
      p,
    );
  assert.equal(
    (await api("PUT", at("/apps"), { token: token.octocat, body: {} })).status,
    405,
  );
  assert.equal(fake.calls.length, m);
});

test("an account is connected here when the integration says how: what to type in, or the service's own sign-in with the OAuth app a manager saved", async () => {
  const oauth = { type: "oauth2", clientGuide: "Open **Settings**." };
  const key = {
    type: "secrets",
    label: "API token",
    plain: ["region"],
    fields: {
      type: "object",
      properties: {
        token: { type: "string", title: "Token" },
        region: { type: "string", enum: ["eu", "us"] },
      },
      required: ["token"],
    },
  };
  fake.state.auth = { notion_db: { oauth, key } };
  const begin = async (who = "octocat") =>
    (
      await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
        token: token[who],
      })
    ).data;
  const go = (id: string, step: string, body: unknown) =>
    api("POST", at(`/connections/${id}/${step}`), {
      token: token.octocat,
      body,
    });
  const setup = {
    redirectUri: CONTRACT.connect.redirectUri,
    guide: "Open **Settings**.",
    clientId: "",
  };
  const signInWay = {
    id: "oauth",
    kind: "sign-in",
    label: "Notion",
    ready: false,
    setup,
  };
  const keyWay = {
    id: "key",
    kind: "fields",
    label: "API token",
    fields: [
      {
        name: "token",
        label: "Token",
        hint: "",
        kind: "secret",
        required: true,
      },
      {
        name: "region",
        label: "region",
        hint: "",
        kind: "choice",
        required: false,
        options: [
          { value: "eu", label: "eu" },
          { value: "us", label: "us" },
        ],
      },
    ],
  };
  const one = await begin();
  const target = { app: "app_connector.notion_db", requirement: "account" };
  assert.deepEqual(one, {
    id: one.id,
    status: "pending",
    app: "Notion",
    target,
    methods: [signInWay, keyWay],
  });

  // Typed in. What the integration does not take is the person's to look at again, and nothing is saved.
  assert.equal(
    (await go(one.id, "fields", { method: "key", fields: {} })).data.code,
    "invalid_input",
  );
  for (const body of [
    { method: "oauth", fields: {} },
    { method: "constructor", fields: {} },
    { method: "key" },
  ])
    assert.equal(
      (await go(one.id, "fields", body)).data.code,
      "invalid_input",
      JSON.stringify(body),
    );
  const typed = await go(one.id, "fields", {
    method: "key",
    fields: { token: "typed-secret", region: "eu" },
  });
  assert.deepEqual(typed.data, {
    id: one.id,
    status: "completed",
    app: "Notion",
    target,
    account: "me at Notion",
  });

  // The sign-in: not before the team's OAuth app is there, which a manager saves, and changes, once for everyone.
  await api("DELETE", at("/accounts/acc_notion_db"), { token: token.octocat });
  const two = await begin();
  const early = await go(two.id, "sign-in", { method: "oauth" });
  assert.deepEqual([early.status, early.data.code], [409, "client_needed"]);
  assert.equal(
    (await go(two.id, "client", { method: "oauth", clientId: " " })).data.code,
    "invalid_input",
  );
  const saved = await go(two.id, "client", {
    method: "oauth",
    clientId: "cid-1",
    clientSecret: "typed-secret",
  });
  assert.deepEqual(saved.data.methods[0], {
    ...signInWay,
    ready: true,
    setup: { ...setup, clientId: "cid-1" },
  });
  await go(two.id, "client", { method: "oauth", clientId: "cid-2" });
  assert.deepEqual(
    fake.state.clients.map((c) => [c.clientId, c.clientSecret, c.revision]),
    [["cid-2", null, 2]],
    "changed, not a second one",
  );
  const there = await go(two.id, "sign-in", { method: "oauth" });
  assert.deepEqual(there.data, {
    id: two.id,
    status: "pending",
    url: `${fake.url}/finish/${two.id}`,
  });
  // To someone who does not manage it there is nothing to set up, only to sign in.
  fake.state.role = "member";
  assert.deepEqual((await begin()).methods[0], {
    id: "oauth",
    kind: "sign-in",
    label: "Notion",
    ready: true,
  });
  fake.state.role = "owner";
  // A form this app cannot draw whole is not drawn in part.
  fake.state.auth = {
    notion_db: {
      key: {
        ...key,
        fields: {
          type: "object",
          properties: { token: { type: "string" }, nested: { type: "object" } },
        },
      },
    },
  };
  assert.equal(
    (
      await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
        token: token.octocat,
      })
    ).data.code,
    "bad_upstream",
  );
  fake.state.auth = {};
});

test("GitHub makes the team's app from a button: nobody types a thing, and only who pressed it can finish it, once", async () => {
  fake.state.clients = [];
  fake.state.auth = {
    notion_db: {
      oauth: { type: "oauth2", tokenUrl: `${gh.url}/login/oauth/access_token` },
    },
  };
  const { id, methods } = (
    await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
      token: token.octocat,
    })
  ).data;
  assert.deepEqual(methods[0].setup.making, { by: "button", owners: [] });
  const env = {
    GATEWAY_GITHUB_ORG: "Acme",
    GATEWAY_GITHUB_REPOS: "clankerlabs/hq,clankerlabs/site,octocat/own",
  };
  assert.deepEqual(
    (
      makingOf(
        { env: standIn(env), person: standIn({ login: "Octocat" }) },
        standIn({ issuer: "https://github.com/login/oauth/access_token" }),
      )! as { owners?: readonly string[] }
    ).owners,
    ["acme", "clankerlabs"],
    "the organizations that admit people, never the person's own account twice",
  );
  const press = (body: object, who = "octocat") =>
    api("POST", at(`/connections/${id}/app`), {
      token: token[who],
      body: { method: "oauth", ...body },
    });
  const { to, manifest } = (await press({ owner: "clankerlabs" })).data;
  const state = new URL(to).searchParams.get("state");
  assert.equal(
    to,
    `${gh.url}/organizations/clankerlabs/settings/apps/new?state=${state}`,
  );
  assert.equal(
    new URL((await press({})).data.to).pathname,
    "/settings/apps/new",
    "the person's own account",
  );
  assert.deepEqual(
    [
      manifest.public,
      manifest.callback_urls,
      manifest.redirect_url,
      manifest.setup_url,
    ],
    [
      false,
      [CONTRACT.connect.redirectUri],
      `${APP_ORIGIN}/account/tools/${id}/app`,
      `${APP_ORIGIN}/account/installed`,
    ],
  );
  assert.ok(
    manifest.name.length <= 34 &&
      !("workflows" in manifest.default_permissions),
  );
  assert.equal((await press({ owner: "a/../b" })).data.code, "invalid_input");

  const finish = (body: unknown, who = "octocat", to = id) =>
    api("POST", at(`/connections/${to}/app/made`), { token: token[who], body });
  gh.state.appCodes.add("good").add("other");
  // Somebody led here with a code of another's app saves nothing: no state of theirs names it.
  for (const body of [
    { code: "other", state: "0".repeat(64) },
    { code: "other" },
    { state },
    { code: "a/b", state },
  ])
    assert.deepEqual(
      [(await finish(body)).status, (await finish(body)).data.code],
      [410, "app_over"],
      JSON.stringify(body),
    );
  const lured = new URL((await press({})).data.to).searchParams.get("state");
  await connect("hubot");
  assert.equal(
    (await finish({ code: "other", state: lured }, "hubot")).data.code,
    "app_over",
  );
  assert.equal(
    (await finish({ code: "other", state: lured })).data.code,
    "app_over",
    "spent by the one it was not for",
  );
  assert.deepEqual(
    [fake.state.clients, gh.state.appCodes.has("other")],
    [[], true],
  );

  const made = await finish({ code: "good", state });
  assert.equal(made.status, 204);
  assert.deepEqual(
    fake.state.clients.map((c) => [c.clientId, c.clientSecret]),
    [["Iv1.made", "typed-secret-made"]],
  );
  assert.equal(
    (await finish({ code: "good", state })).data.code,
    "app_over",
    "taken once",
  );
  // The repositories are still to be chosen there, and that is remembered here until the manager comes back from it.
  const step = async () =>
    (await api("GET", at(`/connections/${id}`), { token: token.octocat })).data
      .methods[0];
  assert.deepEqual(
    [(await step()).ready, (await step()).setup.install],
    [
      true,
      {
        page: `${gh.url}/apps/team-apps/installations/new?state=${encodeURIComponent(`tools/${id}`)}`,
        projects: [],
      },
    ],
  );
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await api("POST", at(`/connections/${id}/app/installed`), {
          token: token.octocat,
        })
      ).status,
      204,
    );
  assert.deepEqual(
    [(await step()).ready, (await step()).setup.install],
    [true, undefined],
  );
  const late = new URL((await press({})).data.to).searchParams.get("state");
  assert.equal(
    (await finish({ code: "gone", state: late })).data.code,
    "upstream_unavailable",
  );

  fake.state.role = "member";
  assert.equal((await press({})).data.code, "manager_only");
  fake.state.role = "owner";
  fake.state.auth = {};
  fake.state.clients = [];
});

test("what Google and Slack offer for making the team's app is offered too; any other service's is made by hand", async () => {
  const redirectUri = CONTRACT.connect.redirectUri;
  const making = async (way: { tokenUrl: string; scopes?: string[] }) => {
    fake.state.auth = { notion_db: { oauth: { type: "oauth2", ...way } } };
    return (
      await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
        token: token.octocat,
      })
    ).data.methods[0].setup.making;
  };
  assert.deepEqual(await making({ tokenUrl: "https://accounts.google.com" }), {
    by: "file",
    page: "https://console.cloud.google.com/auth/clients/create",
  });
  const slack = await making({
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    scopes: ["chat:write"],
  });
  const page = new URL(slack.page);
  const manifest = JSON.parse(page.searchParams.get("manifest_json")!);
  assert.deepEqual(
    [
      slack.by,
      page.origin,
      page.searchParams.get("new_app"),
      manifest.oauth_config,
    ],
    [
      "form",
      "https://api.slack.com",
      "1",
      { redirect_urls: [redirectUri], scopes: { bot: ["chat:write"] } },
    ],
  );
  assert.equal(
    await making({ tokenUrl: "https://elsewhere.example/token" }),
    undefined,
  );
  fake.state.auth = { notion_db: { oauth: { type: "oauth2" } } };
  const { id } = (
    await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
      token: token.octocat,
    })
  ).data;
  assert.equal(
    (
      await api("POST", at(`/connections/${id}/app`), {
        token: token.octocat,
        body: { method: "oauth" },
      })
    ).data.code,
    "invalid_input",
  );
  fake.state.auth = {};
});

test("removing an app; the integration's own app for administering it is not one of the team's", async () => {
  await fetch(
    (
      await api("POST", at("/apps/app_connector.notion_db/accounts/account"), {
        token: token.octocat,
      })
    ).data.url,
  );
  const names = async () =>
    (await api("GET", at(), { token: token.octocat })).data.apps.map(
      (a: { name: unknown }) => a.name,
    );
  assert.ok((await names()).includes("Notion"));
  assert.equal(
    (
      await api("DELETE", at("/apps/app_connector.notion_db"), {
        token: token.octocat,
      })
    ).status,
    204,
  );
  assert.ok(!(await names()).includes("Notion"));
  const own = {
    ...CONTRACT.app,
    id: "app_own",
    name: "Its own",
    copiedFrom: { reference: `${fake.url}/api/openapi.json` },
  };
  fake.state.refuse = {
    "GET /inventory": {
      status: 200,
      body: {
        ...CONTRACT.inventory,
        apps: [
          CONTRACT.app,
          own,
          {
            ...own,
            id: "app_other",
            name: "Other",
            copiedFrom: { reference: "https://elsewhere.example/openapi.json" },
          },
        ],
      },
    },
  };
  assert.deepEqual(await names(), ["Workflows", "Other"]);
  fake.state.refuse = {};
});

test("a page that is not one a browser may be sent to is an answer this server cannot read", async () => {
  const call =
    "POST /apps/app_connector.weather/accounts/app/account/connections";
  for (const url of [
    "javascript:alert(1)",
    "https://user:pass@tools.example/",
    "",
    null,
  ]) {
    fake.state.refuse = {
      [call]: { status: 200, body: { ...CONTRACT.connect, url } },
    };
    const r = await api(
      "POST",
      at("/apps/app_connector.weather/accounts/account"),
      { token: token.octocat },
    );
    assert.equal(r.data.code, "bad_upstream", String(url));
  }
  fake.state.refuse = {};
});

test("the workflows of every app, shaped and capped; an app that does not answer is named, not left out quietly", async () => {
  const r = await api("GET", at("/workflows"), { token: token.octocat });
  assert.deepEqual(r.data, {
    workflows: [
      {
        app: WORKFLOWS,
        appName: "Workflows",
        name: "nightly",
        description: "The nightly report",
        input: null,
      },
      {
        app: WORKFLOWS,
        appName: "Workflows",
        name: "pr-review",
        description: "Review a pull request and post notes",
        input: {
          fields: [
            {
              name: "url",
              type: "string",
              description: "The pull request",
              required: true,
            },
            { name: "deep", type: "boolean", description: "", required: false },
          ],
        },
      },
    ],
    unread: [],
  });
  fake.state.refuse = {
    "GET /apps/app_connector.github/workflows": { status: 500 },
  };
  const partly = await api("GET", at("/workflows"), { token: token.octocat });
  assert.equal(partly.data.workflows.length, 2);
  assert.deepEqual(partly.data.unread, ["GitHub"]);
  // So is one that refuses the question: the other apps' workflows are still listed.
  fake.state.refuse = {
    "GET /apps/app_connector.github/workflows": { status: 409 },
  };
  assert.deepEqual(
    (await api("GET", at("/workflows"), { token: token.octocat })).data.unread,
    ["GitHub"],
  );
  // A refusal of the connection itself is the whole answer.
  fake.state.refuse = {
    "GET /apps/app_connector.github/workflows": { status: 403 },
  };
  assert.equal(
    (await api("GET", at("/workflows"), { token: token.octocat })).data.code,
    "scope_missing",
  );
  fake.state.refuse = {};
});

test("a run: started with the person's connection, announced in the channel as them with a link to HQ's own list; a thread keeps it in the thread; then listed and stopped", async () => {
  const r = await start("octocat", {
    workflow: "pr-review",
    input: { url: "https://github.com/a/b/pull/1" },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.posted, true);
  assert.deepEqual(
    [r.data.run.app, r.data.run.workflow, r.data.run.status],
    [WORKFLOWS, "pr-review", "running"],
  );
  const sent = fake.calls.at(-1);
  assert.equal(sent.method, "POST");
  assert.deepEqual(
    { ...sent.body, key: null },
    {
      workflow: "pr-review",
      input: { url: "https://github.com/a/b/pull/1" },
      key: null,
    },
  );
  assert.match(sent.body.key, /^[0-9a-f]{64}$/);
  const msg = (
    await api("GET", `/b/${WS}/messages?channel=dev`, { token: token.octocat })
  ).data.messages.find((m: { text: string }) => m.text.startsWith("Started"));
  assert.equal(
    msg.by.actor,
    "gateway:user:octocat",
    "posted as the person, in person",
  );
  assert.equal(
    msg.text,
    `Started pr-review on Tools: [see its progress](${APP_ORIGIN}/you/automations)`,
  );
  assert.equal(r.data.message.id, msg.id);
  const t = await start("octocat", { threadId: msg.id });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  const thread = (
    await api("GET", `/b/${WS}/messages/${msg.id}`, { token: token.octocat })
  ).data.replies;
  assert.ok(
    thread.some(
      (m: { re: unknown; text: string }) =>
        m.re === msg.id && m.text.startsWith("Started nightly"),
    ),
    JSON.stringify(thread),
  );
  const listed = await api("GET", at("/runs"), { token: token.octocat });
  assert.deepEqual(
    listed.data.runs.map((x: { id: unknown }) => x.id),
    [t.data.run.id, r.data.run.id],
    "newest first",
  );
  const stopped = await api(
    "POST",
    at(`/apps/${WORKFLOWS}/runs/${r.data.run.id}/stop`),
    { token: token.octocat },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.data));
  assert.equal(stopped.data.status, "terminated");
  assert.equal(
    (
      await api("POST", at(`/apps/${WORKFLOWS}/runs/run-nope/stop`), {
        token: token.octocat,
      })
    ).status,
    404,
  );
});

test("runs are answered in the API's own words, with why one failed; a status nobody defined is no run", async () => {
  fake.state.refuse = {
    [`GET /apps/${WORKFLOWS}/workflow-runs`]: {
      status: 200,
      body: {
        items: [
          ...CONTRACT.runs.items,
          { ...CONTRACT.start, id: "odd", status: "exploded" },
        ],
      },
    },
  };
  const { runs } = (await api("GET", at("/runs"), { token: token.octocat }))
    .data;
  fake.state.refuse = {};
  assert.deepEqual(
    runs.map((r: { id: unknown; status: unknown; error: unknown }) => [
      r.id,
      r.status,
      r.error,
    ]),
    [
      ["run-4", "paused", undefined],
      ["run-3", "errored", "No such repository"],
      ["run-2", "complete", undefined],
      ["run-1", "running", undefined],
    ],
  );
  assert.ok(runs.every((r: Json) => RUN_STATUSES.includes(r.status)));
});

test("what cannot be started is refused before the integration is asked to", async () => {
  const n = launches();
  const code = async (body: unknown, key?: null | string) =>
    (await start("octocat", body!, key!)).data.code;
  assert.equal(await code({ input: "text" }), "bad_input");
  assert.equal(await code({ input: { x: "y".repeat(17000) } }), "too_large");
  assert.equal(await code({ channel: "Not A Channel" }), "bad_channel");
  assert.equal(await code({ channel: undefined }), "bad_channel");
  assert.equal(await code({ threadId: "../x" }), "bad_thread");
  assert.equal(await code({ workflow: ".." }), "bad_workflow");
  assert.equal(await code({ app: undefined }), "bad_workflow");
  for (const key of [null, "x".repeat(129), "has space", "ünï"])
    assert.equal(await code({}, key), "bad_idempotency_key", String(key));
  // a workspace with no board of its name has nowhere to announce a run
  assert.equal(
    (
      await api("POST", `/w/noboard${at("/runs")}`, {
        token: token.octocat,
        body: { app: WORKFLOWS, workflow: "nightly", channel: "dev" },
        headers: { "idempotency-key": "k" },
      })
    ).status,
    404,
  );
  assert.equal(launches(), n);
});

test("a channel closed to the person is refused before the run starts", async () => {
  // hubot, who manages the board, keeps `private/` to themselves.
  const closed = await api("POST", `/b/${WS}/grants/batch`, {
    token: token.hubot,
    body: {
      grants: [
        {
          principals: [{ kind: "user", userId: "hubot" }],
          can: { "private/": "all" },
        },
        { principals: [{ kind: "everyone" }], can: { "private/": [] } },
      ],
    },
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const n = launches();
  const r = await start("octocat", { channel: "private/plans" });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal(r.data.code, "not_allowed");
  assert.equal(launches(), n);
});

test("an agent's token never uses its owner's connection", async () => {
  const agent = (
    await api("POST", "/auth/agent-token", {
      token: token.octocat,
      body: { agent: "pod" },
    })
  ).data.token;
  assert.equal(
    (await api("GET", at(), { token: agent })).data.code,
    "person_only",
  );
  const r = await api("POST", `/w/${WS}${at("/runs")}`, {
    token: agent,
    body: { app: WORKFLOWS, workflow: "nightly", channel: "dev" },
    headers: { "idempotency-key": "k" },
  });
  assert.equal(r.data.code, "person_only");
});

test("the integration's refusals become short gateway errors, its own text never repeated", async () => {
  const run = `POST /apps/${WORKFLOWS}/workflow-runs`;
  for (const [status, code, want] of [
    [403, 403, "scope_missing"],
    [402, 403, "upstream_refused"],
    [404, 404, "workflow_not_found"],
    [409, 409, "upstream_conflict"],
    [422, 400, "invalid_input"],
    [429, 429, "upstream_rate_limited"],
    [500, 502, "upstream_unavailable"],
    [302, 502, "bad_upstream"],
  ] as [number, number, string][]) {
    fake.state.refuse = {
      [run]: {
        status,
        headers: (status === 302
          ? { location: "https://elsewhere.example/" }
          : {}) as Record<string, string>,
      },
    };
    const r = await start("octocat");
    assert.equal(r.status, code, JSON.stringify(r.data));
    assert.equal(r.data.code, want);
    assert.equal(Boolean(r.data.connect), want === "scope_missing");
  }
  // Changing what everyone there shares is refused to a member as that, not as a consent to give again.
  fake.state.refuse = { "DELETE /accounts/acc_github": { status: 403 } };
  const r = await api("DELETE", at("/accounts/acc_github"), {
    token: token.octocat,
  });
  assert.equal(r.data.code, "manager_only");
  assert.equal(r.data.connect, undefined);
  fake.state.refuse = {};
  fake.state.role = "member";
  assert.equal(
    (await api("GET", at(), { token: token.octocat })).data.canManage,
    false,
  );
  fake.state.role = "owner";
  assert.ok(!seen.join("\n").includes("SECRET-SERVICE-TEXT"));
});

test("a token the integration no longer accepts is a 409 not_connected, revoked; one about to expire is refreshed first", async () => {
  await connect("mona");
  fake.forget();
  const r = await api("GET", at(), { token: token.mona });
  assert.equal(r.status, 409);
  assert.equal(r.data.reason, "revoked");
  fake.state.expiresIn = 30;
  await connect("mona");
  fake.state.expiresIn = 3600;
  const before = fake.exchanges.length;
  assert.equal((await api("GET", at(), { token: token.mona })).status, 200);
  const refresh = fake.exchanges
    .slice(before)
    .find((x) => x.grant_type === "refresh_token");
  assert.equal(
    refresh!.client_id,
    `${PUBLIC_ORIGIN}/connect/tools/client.json`,
  );
  assert.equal(
    fake.calls.at(-1).bearer,
    `itok-${fake.exchanges.length}-secret`,
    "the refreshed token is the bearer",
  );
  assert.equal(
    (await api("DELETE", "/connect/tools", { token: token.mona })).status,
    204,
  );
  assert.equal((await api("GET", at(), { token: token.mona })).status, 409);
});

test("access not granted is access_required: no connect hint, and the connection is cleared; any other 403 keeps it", async () => {
  for (const code of ["ACCESS_REQUIRED", "ORG_MEMBERSHIP_REQUIRED"]) {
    await connect("mona");
    fake.state.refuse = { "GET /context": { status: 403, code } };
    const r = await api("GET", at(), { token: token.mona });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, "access_required", code);
    assert.equal(r.data.connect, undefined, "reconnecting cannot help");
    fake.state.refuse = {};
    assert.equal(
      (await api("GET", at(), { token: token.mona })).data.code,
      "not_connected",
    );
    const row = (
      await api("GET", "/connect", { token: token.mona })
    ).data.servers.find((x: { name: string }) => x.name === "tools");
    assert.deepEqual([row.connected, row.access], [false, "refused"]);
  }
  await connect("mona");
  fake.state.refuse = { "GET /context": { status: 403 } };
  assert.equal(
    (await api("GET", at(), { token: token.mona })).data.code,
    "scope_missing",
  );
  fake.state.refuse = {};
  assert.equal(
    (await api("GET", at(), { token: token.mona })).status,
    200,
    "kept",
  );
});

test("the per-person limit: refused starts cost nothing, runs asked for together are counted once each, then 429 with retry-after; another person is unaffected", async () => {
  await connect("hubot");
  fake.state.refuse = {
    [`POST /apps/${WORKFLOWS}/workflow-runs`]: { status: 403 },
  };
  for (let i = 0; i < RUN_LIMIT + 2; i++)
    assert.equal((await start("hubot")).data.code, "scope_missing");
  fake.state.refuse = {};
  const together = await Promise.all(
    Array.from({ length: RUN_LIMIT + 5 }, () => start("hubot")),
  );
  assert.equal(together.filter((r) => r.status === 201).length, RUN_LIMIT);
  const over = together.find((r) => r.status !== 201);
  assert.equal(over!.status, 429);
  assert.equal(over!.data.code, "rate_limited");
  assert.ok(Number(over!.retryAfter) >= 1);
  await connect("cy");
  assert.equal((await start("cy")).status, 201);
});

test("a repeat of a request, after or at once, is the FIRST run and one announcement; another person's same key is their own; another run under the key is refused", async () => {
  await connect("ada");
  await connect("bea");
  const n = fake.runs.size;
  const both = await Promise.all([
    start("ada", { channel: "once" }, "tap"),
    start("ada", { channel: "once" }, "tap"),
  ]);
  const again = await start("ada", { channel: "once" }, "tap");
  for (const r of [...both, again]) {
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.run.id, both[0].data.run.id);
    assert.equal(r.data.posted, true);
  }
  assert.equal(fake.runs.size, n + 1);
  const said = (
    await api("GET", `/b/${WS}/messages?channel=once`, { token: token.ada })
  ).data.messages.filter((m: { text: string }) => m.text.startsWith("Started"));
  assert.equal(said.length, 1, "announced once");
  assert.notEqual(
    (await start("bea", { channel: "once" }, "tap")).data.run.id,
    again.data.run.id,
  );
  assert.equal(
    (await start("ada", { channel: "once", workflow: "pr-review" }, "tap")).data
      .code,
    "upstream_conflict",
  );
});

test("an announcement the board cannot take is posted:false beside the run, never a start that failed", async () => {
  const input = { channel: "a", text: "t", id: "run-1" };
  assert.deepEqual(
    await announceRun(
      async () => new Response("{}", { status: 503 }),
      standIn(input),
    ),
    { posted: false, status: 503, message: null },
  );
  const unreachable = async () => {
    throw new Error("the board is gone");
  };
  assert.deepEqual(await announceRun(unreachable, standIn(input)), {
    posted: false,
    status: 502,
    message: null,
  });
  assert.deepEqual(
    await announceRun(
      async () => Response.json({ message: { id: 7 } }, { status: 201 }),
      standIn(input),
    ),
    { posted: true, status: 201, message: { id: 7 } },
  );
  assert.deepEqual(
    await announceRun(
      async () => new Response("not json", { status: 201 }),
      standIn(input),
    ),
    { posted: true, status: 201, message: null },
  );
});

test("the token is in no answer and no log line; every audit line names the outcome and no value", () => {
  for (const text of [seen.join("\n"), srv.log])
    assert.ok(!/itok-\d+-secret|irt-\d+|typed-secret|PRIVATE-KEY/.test(text));
  const outcomes = srv.log
    .split("\n")
    .filter((l) => l.startsWith('{"integration":'))
    .map((l) => JSON.parse(l))
    .map((o) => (assert.ok(o.integration && o.login), o.outcome));
  for (const o of [
    "started",
    "run_stopped",
    "app_added",
    "account_started",
    "account_connected",
    "account_sign_in",
    "client_saved",
    "client_changed",
    "app_removed",
    "account_removed",
    "refused:rate_limited",
  ])
    assert.ok(outcomes.includes(o), o);
});

test("GET /broker/asked: how long ago the person wrote to an agent of theirs, on any board, and of nobody else's words", async () => {
  const repos = ["clankerlabs/hq"];
  const asked = async (subject = "github:1001") => {
    const r = await fetch(`${srv.url}/broker/asked`, {
      headers: {
        authorization: `Bearer ${capability(subject, repos)}`,
        "x-factory-subject": subject,
        "x-factory-repos": repos.join(","),
      },
    });
    assert.equal(r.status, 200);
    return (await r.text().then(JSON.parse)).ago_s;
  };
  assert.equal((await fetch(`${srv.url}/broker/asked`)).status, 401);
  assert.equal(await asked(), null, "never");
  const post = async (token: string, channel: string, text: string) =>
    assert.equal(
      (
        await api("POST", `/b/${WS}/messages`, {
          token,
          body: { channel, text },
        })
      ).status,
      201,
    );
  await post(
    token.octocat!,
    "general",
    "good morning, and mail me at octocat/x",
  );
  await post(token.hubot!, "agents/octocat/pod", "somebody else's word");
  await post(token.hubot!, "general", "@octocat/pod run the tests");
  await sleep(300);
  assert.equal(
    await asked(),
    null,
    "none of these is octocat writing to an agent of theirs",
  );
  await post(token.octocat!, "agents/octocat/pod", "run the tests");
  await waitFor(async () => (await asked()) !== null, {
    what: "the message in the agent's channel",
  });
  assert.ok((await asked()) <= 2);
  assert.equal(await asked("github:1002"), null, "hubot's own answer");
  await post(token.hubot!, "general", "hey @hubot/reviewer, look");
  await waitFor(async () => (await asked("github:1002")) !== null, {
    what: "the message that names the agent",
  });
});
