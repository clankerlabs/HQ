// What a person does at the host's tools server without seeing a page of it (src/tools/routes.ts, src/tools/session.ts):
// connecting it in one tap, answering what an agent asks, finishing a sign-in at a service. The server is a double that
// knows a person only by the sign-in this gateway gave it, as a real one does, so a call made for somebody else fails here.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { listen, tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";

const PUBLIC = "https://api.clanker.test";
const APP = "https://app.clanker.test";
const SECRET = randomBytes(32).toString("hex");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

let gh: Awaited<ReturnType<typeof fakeGithub>>,
  double: Awaited<ReturnType<typeof toolsDouble>>,
  srv: Awaited<ReturnType<typeof testServer>>,
  dir: string;
const token: Record<string, unknown> = {};

/** Three apps: one that needs no account, one the person has theirs at, one they do not; and the server's own. */
const app = (id: string, need: string | null = null, more = {}) => ({
  id,
  name: id.toUpperCase(),
  activeVersion: "v1",
  copiedFrom: null,
  requirements: {
    accounts: need ? { svc: { scope: "user", provider: need } } : {},
  },
  ...more,
});
const INVENTORY = {
  apps: [
    app("app_a"),
    app("app_b", "prv_1"),
    app("app_c", "prv_2"),
    app("app_off", null, { activeVersion: null }),
  ],
  links: [{ app: "app_b", account: "acc_1" }],
  accounts: [{ id: "acc_1", provider: "prv_1" }],
};

async function toolsDouble() {
  const state = {
    down: false,
    sessions: new Map(),
    addresses: [] as Json[],
    consents: [] as Json[],
    answers: [] as Json[],
    signIns: 0,
    ended: 0,
    approvals: {} as Record<string, Json>,
    callbacks: {} as Record<string, Json>,
    live: new Set(),
    lists: [] as Json[],
    agents: [] as Json[],
    hooks: {} as Record<string, Json>,
    runs: {} as Record<string, Json>,
    revoked: [] as Json[],
    schedules: [] as Json[],
    scheduled: [] as Json[],
    looks: 0,
  };
  const begun = new Map(); // cookie -> the sign-in it began
  const codes = new Map(); // authorization code -> {challenge, session}
  let base = "";
  let n = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const u = new URL(req.url!, "http://x");
      const send = (status: number, data: unknown, headers = {}) => {
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        res.end(JSON.stringify(data));
      };
      const at = `${req.method} ${u.pathname}`;
      if (state.down) return send(503, {});
      const resource =
        /^GET \/\.well-known\/oauth-protected-resource\/(api|mcp)$/.exec(
          at,
        )?.[1];
      if (resource)
        return send(200, {
          resource: `${base}/${resource}`,
          authorization_servers: [`${base}/api/auth`],
        });
      if (at === "GET /.well-known/oauth-authorization-server/api/auth")
        return send(200, {
          issuer: `${base}/api/auth`,
          authorization_endpoint: `${base}/api/auth/oauth2/authorize`,
          token_endpoint: `${base}/api/auth/oauth2/token`,
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
        });
      if (at === "POST /api/auth/oauth2/token") {
        const form = Object.fromEntries(new URLSearchParams(raw));
        const code = codes.get(form.code);
        // A token of a code whose session has ended is no use, as on a real one.
        if (
          !code ||
          s256(form.code_verifier ?? "") !== code.challenge ||
          !state.sessions.has(code.session)
        )
          return send(400, { error: "invalid_grant" });
        state.live.add(form.code);
        return send(200, {
          access_token: `at-${form.code}`,
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: `rt-${form.code}`,
        });
      }
      const body = raw ? JSON.parse(raw) : null;
      if (at === "POST /api/auth/sign-in/social") {
        state.signIns++;
        state.addresses.push(req.headers["x-forwarded-for"]);
        const verifier = randomBytes(32).toString("base64url");
        const cookie = `begun=${++n}`;
        begun.set(cookie, { verifier, state: `st-${n}`, body });
        const q = new URLSearchParams({
          response_type: "code",
          client_id: new URL(base).host,
          redirect_uri: `${base}/api/auth/callback/sso`,
          scope: "openid email profile",
          state: `st-${n}`,
          code_challenge: s256(verifier),
          code_challenge_method: "S256",
        });
        return send(
          200,
          { url: `${APP}/auth/tools?${q}`, redirect: false },
          { "set-cookie": `${cookie}; Path=/; HttpOnly` },
        );
      }
      const cookie = req.headers.cookie ?? "";
      if (at === "GET /api/auth/callback/sso") {
        const b = begun.get(cookie);
        if (!b || b.state !== u.searchParams.get("state")) return send(400, {});
        const r = await fetch(`${srv.url}/sign-in/token`, {
          method: "POST",
          headers: {
            authorization: `Basic ${btoa(`${encodeURIComponent(new URL(base).host)}:${SECRET}`)}`,
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            redirect_uri: `${base}/api/auth/callback/sso`,
            code: u.searchParams.get("code")!,
            code_verifier: b.verifier,
          }),
        });
        if (!r.ok) return send(401, {});
        const session = `session=${++n}`;
        state.sessions.set(
          session,
          JSON.parse(
            Buffer.from(
              (await r.text().then(JSON.parse)).id_token.split(".")[1],
              "base64url",
            ),
          ).name,
        );
        return send(
          302,
          {},
          { location: "/", "set-cookie": `${session}; Path=/; HttpOnly` },
        );
      }
      // What the app asks with the person's connection, not in a session of theirs.
      if (req.headers.authorization?.startsWith("Bearer ")) {
        if (at === "GET /api/context")
          return send(200, {
            organization: "org_1",
            slug: "acme",
            role: "member",
          });
        if (at === "GET /api/organizations/org_1/inventory")
          return send(200, { apps: [], accounts: [], links: [], appLinks: [] });
        // An app with a timer of the person's own, as its page there is read (src/integrations).
        const own = at.replace("/api/organizations/org_1", "");
        if (own === "GET /apps/app_a")
          return send(200, { id: "app_a", name: "Mail" });
        if (own === "GET /apps/app_a/access")
          return send(200, {
            canManage: false,
            audience: { kind: "everyone" },
            revision: "r1",
          });
        if (own === "GET /apps/app_a/schedules/definitions")
          return send(200, state.schedules);
        if (/^GET \/apps\/app_a\/webhook(-definitions|-sources|s)$/.test(own))
          return send(200, []);
        if (own === "GET /scheduled-runs") {
          state.looks++;
          return send(200, state.scheduled);
        }
      }
      const person = state.sessions.get(cookie);
      if (!person) return send(401, {});
      if (req.method === "POST" && req.headers.origin !== base)
        return send(403, {});
      if (at === "GET /api/auth/organization/list")
        return send(200, [{ id: "org_1" }]);
      if (at === "POST /api/auth/sign-out") {
        state.sessions.delete(cookie);
        state.ended++;
        return send(200, {});
      }
      const back = (q: URLSearchParams) => {
        const code = `code-${++n}`;
        codes.set(code, {
          challenge: q.get("code_challenge"),
          session: cookie,
        });
        const to = new URL(q.get("redirect_uri")!);
        for (const [k, v] of Object.entries({
          code,
          state: q.get("state") ?? "",
        }))
          to.searchParams.set(k, v);
        return to.href;
      };
      if (at === "GET /api/auth/oauth2/authorize") {
        const known =
          u.searchParams.get("prompt") !== "consent" &&
          state.consents.some(
            (c) =>
              c.person === person &&
              c.client === u.searchParams.get("client_id"),
          );
        return send(200, {
          redirect: true,
          url: known ? back(u.searchParams) : `/oauth/consent${u.search}`,
        });
      }
      if (at === "POST /api/auth/oauth2/consent") {
        const q = new URLSearchParams(body.oauth_query);
        state.consents.push({
          person,
          client: q.get("client_id"),
          accept: body.accept,
          organization: req.headers["x-executor-organization"],
          grant: req.headers["x-executor-grant-settings"],
        });
        return send(200, { url: back(q) });
      }
      if (at === "GET /api/organizations/org_1/mcp-connections")
        return send(
          200,
          state.lists.filter((l) => l.person === person),
        );
      if (at === "GET /api/organizations/org_1/mcp-agents")
        return send(
          200,
          state.agents.filter((a) => a.person === person),
        );
      if (at === "GET /api/organizations/org_1/inventory")
        return send(200, INVENTORY);
      if (at === "POST /api/organizations/org_1/mcp-connections") {
        const { id: list, ...policy } = body;
        state.lists.push({ id: list, person, policy });
        return send(200, {});
      }
      const list =
        /^\/api\/organizations\/org_1\/mcp-connections\/([^/]+)(\/revoke)?$/.exec(
          u.pathname,
        );
      if (list) {
        const found = state.lists.find(
          (l) => l.id === list[1] && l.person === person,
        );
        if (!found) return send(404, {});
        if (list[2]) state.lists = state.lists.filter((l) => l !== found);
        else found.policy = body;
        return send(200, {});
      }
      const agent =
        /^\/api\/organizations\/org_1\/mcp-agents\/([^/]+)\/revoke$/.exec(
          u.pathname,
        )?.[1];
      if (agent) {
        state.revoked.push([person, agent]);
        return send(200, {});
      }
      const hook =
        /^\/api\/organizations\/org_1\/webhook-setup\/app_a\/([^/]+)(\/confirm-removal)?$/.exec(
          u.pathname,
        );
      if (hook) {
        const h = state.hooks[hook[1]!];
        if (!h || h.person !== person)
          return send(404, { message: "SERVER-TEXT" });
        if (hook[2]) h.step = "done";
        else if (req.method === "DELETE") h.step = "remove";
        else if (req.method === "POST") {
          if (body.revision !== "r1") return send(409, {});
          if (body.state.bad) return send(422, { message: "SERVER-TEXT" });
          h.step = "done";
          h.given = body;
        }
        return send(200, {
          step: h.step,
          instructions: "Add it.",
          subscription: {
            callbackUrl: `${base}/api/webhooks/app_a/${hook[1]}`,
          },
          revision: "r1",
          stateSchema: {
            type: "object",
            properties: { id: { type: "string" } },
          },
          signingSecret: h.own
            ? { source: "executor", value: "sig-1" }
            : { source: "provider" },
        });
      }
      const run =
        /^\/api\/organizations\/org_1\/scheduled-runs\/([^/]+)\/approval$/.exec(
          u.pathname,
        )?.[1];
      const id =
        run ?? /^\/api\/mcp\/approvals\/([^/]+)$/.exec(u.pathname)?.[1];
      if (id) {
        const a = (run ? state.runs : state.approvals)[id];
        // An agent's request names the session it came in; a scheduled run is its person's and names nothing.
        if (
          !a ||
          a.person !== person ||
          (!run &&
            (u.searchParams.get("sessionId") !== "ses" ||
              u.searchParams.get("grantId") !== "gra"))
        )
          return send(401, {});
        if (req.method === "GET" || a.view.status !== "pending")
          return send(200, a.view);
        if (body.response.content?.bad)
          return send(400, { message: "SERVER-TEXT" });
        state.answers.push({ person, id, ...body });
        a.view = { status: "answered" };
        return send(200, a.view);
      }
      if (at === "POST /api/oauth/callback/resolve") {
        const c =
          state.callbacks[new URL(body.callbackUrl).searchParams.get("state")!];
        return c &&
          c.person === person &&
          body.callbackUrl.startsWith(`${PUBLIC}/tools/callback?`)
          ? send(200, { connection: "con_1", organizationSlug: "acme" })
          : send(404, {});
      }
      if (
        at === "POST /api/organizations/acme/connections/con_1/oauth/complete"
      ) {
        const q = new URL(body.callbackUrl).searchParams;
        return q.has("code") ? send(200, {}) : send(400, {});
      }
      if (at === "GET /api/organizations/acme/connections/con_1")
        return send(200, { target: { name: "Mail" } });
      send(404, {});
    });
  });
  base = (await listen(server)).url;
  return {
    state,
    url: base,
    address: new URL(base).host,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function api(
  method: string,
  p: string,
  who?: null | string,
  body?: unknown,
) {
  const r = await fetch(srv.url + p, {
    method,
    redirect: "manual",
    headers: {
      ...(who ? { authorization: `Bearer ${token[who]}` } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  assert.ok(!text.includes("SERVER-TEXT"));
  return {
    status: r.status,
    to: r.headers.get("location"),
    data: text ? JSON.parse(text) : null,
  };
}
const connections = async (who: string) =>
  Object.fromEntries(
    (await api("GET", "/connect", who)).data.servers.map(
      (s: { name: unknown; connected: unknown }) => [s.name, s.connected],
    ),
  );

before(async () => {
  gh = await fakeGithub({
    users: {
      ghp_octo: { login: "OctoCat", id: 1001 },
      ghp_hubot: { login: "hubot", id: 1002 },
    },
  });
  double = await toolsDouble();
  dir = tempDir("cb-tools-person-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", {
    mode: 0o600,
  });
  const entry = { scopes: ["offline_access"], mintUrl: null, revokeUrl: null };
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat,hubot",
      GATEWAY_DEFAULT_MANAGERS: "octocat",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC,
      GATEWAY_APP_ORIGIN: APP,
      GATEWAY_TOOLS_ORIGIN: double.url,
      GATEWAY_TOOLS_ADDRESS: double.address,
      GATEWAY_CONNECT_SERVERS: JSON.stringify([
        {
          ...entry,
          name: "tools",
          label: "Apps",
          url: `${double.url}/api`,
          api: `${double.url}/api`,
          manage: true,
        },
        {
          ...entry,
          name: "team-tools",
          label: "Agents",
          url: `${double.url}/mcp`,
        },
      ]),
    },
    secrets: {
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
      GATEWAY_TOOLS_SECRET: SECRET,
      GATEWAY_CONNECT_KEY_FILE: keyFile,
    },
  });
  const signIn = async (github_token: string, agent?: string) =>
    (await api("POST", "/auth/token", null, { github_token, agent })).data
      .token;
  token.octo = await signIn("ghp_octo");
  token.hubot = await signIn("ghp_hubot");
  token.agent = await signIn("ghp_octo", "bot");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await double?.close();
  await gh?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("connecting is one tap: the consent is the person's own, and what their agents get asks them each time in a browser", async () => {
  for (const name of ["tools", "team-tools"]) {
    const r = await api("POST", `/connect/${name}/start`, "octo");
    assert.deepEqual(
      [r.status, r.data],
      [200, { url: `${APP}/you/connectors?connected=${name}` }],
    );
  }
  assert.deepEqual(await connections("octo"), {
    tools: true,
    "team-tools": true,
  });
  assert.deepEqual(await connections("hubot"), {
    tools: false,
    "team-tools": false,
  });
  const [app, agents] = double.state.consents;
  assert.deepEqual(
    [app!.person, app!.accept, app!.organization, app!.grant],
    ["octocat", true, "org_1", undefined],
  );
  assert.deepEqual(
    [agents!.person, JSON.parse(agents!.grant)],
    ["octocat", { access: { kind: "all" }, mode: "browser" }],
  );
  // The connection's first token lives as long as the session it was given in.
  assert.equal(double.state.ended, 0);
  // Allowed before: the server asks nothing, and it is connected again.
  const given = double.state.consents.length;
  assert.equal(
    (await api("POST", "/connect/tools/start", "octo")).data.url,
    `${APP}/you/connectors?connected=tools`,
  );
  assert.equal(double.state.consents.length, given);
});

test("opening the app connects a person and their agents by itself, once, and never over what they chose for their agents", async () => {
  const link = (who?: string) => api("POST", "/connect", who);
  const on = (r: { data: Json }) =>
    r.data.servers.map((x: { name: unknown; connected: unknown }) => [
      x.name,
      x.connected,
    ]);
  const both = [
    ["tools", true],
    ["team-tools", true],
  ];
  const before = double.state.consents.length;
  // Two tabs opened together, and the app opened again later.
  assert.deepEqual(
    (await Promise.all([link("hubot"), link("hubot")])).map(on),
    [both, both],
  );
  assert.deepEqual(on(await link("hubot")), both);
  assert.deepEqual(
    double.state.consents.slice(before).map((c) => c.person),
    ["hubot", "hubot"],
  );

  // Agents that may use nothing stay that way when the connection is made again.
  await api("DELETE", "/connect/team-tools", "hubot");
  assert.equal(
    (await api("POST", "/tools/agents", "hubot", { apps: [] })).status,
    204,
  );
  await link("hubot");
  const [list] = double.state.lists;
  assert.deepEqual(
    [list!.policy.apps, JSON.parse(double.state.consents.at(-1)!.grant).access],
    [[], { kind: "connection", id: list!.id }],
  );
  assert.equal(
    (await api("GET", "/tools/agents", "hubot")).data.apps.some(
      (a: { on: unknown }) => a.on,
    ),
    false,
  );
  await api("POST", "/tools/agents", "hubot", { apps: null });

  assert.deepEqual(
    [(await link("agent")).data.code, (await link()).status],
    ["person_only", 401],
  );
  await api("DELETE", "/connect/tools", "hubot");
  double.state.down = true;
  assert.deepEqual(
    [(await link("hubot")).status, (await link("hubot")).data.code],
    [502, "connectors_unavailable"],
  );
  double.state.down = false;
  assert.deepEqual(on(await link("hubot")), both);
  for (const name of ["tools", "team-tools"])
    await api("DELETE", `/connect/${name}`, "hubot");
});

test("both rows say they are the team's own apps, and a person who may not add one is told who can", async () => {
  const rows = (await api("GET", "/connect", "hubot")).data.servers;
  assert.deepEqual(
    rows.map((r: { name: unknown; purpose: unknown; hosted: unknown }) => [
      r.name,
      r.purpose,
      r.hosted,
    ]),
    [
      ["tools", "app", true],
      ["team-tools", "agents", true],
    ],
  );
  assert.deepEqual(
    (({ canManage, managers }) => ({ canManage, managers }))(
      (await api("GET", "/integrations/tools", "octo")).data,
    ),
    { canManage: false, managers: ["octocat"] },
  );
});

test("each session comes from an address of its own, so one person's sign-ins never use up another's", () => {
  const { addresses } = double.state;
  assert.ok(
    addresses.length > 2 &&
      addresses.every((a) => /^fd[0-9a-f]{2}(:[0-9a-f]{4}){3}::1$/.test(a)),
    addresses.join(" "),
  );
  assert.equal(new Set(addresses).size, addresses.length);
});

const pending = (request: object, appName = "Mail") => ({
  status: "pending",
  appName,
  request: { expiresAt: 1800000000000, ...request },
});
const at = (id: string, q = "sessionId=ses&grantId=gra") =>
  `/tools/approvals/${id}?${q}`;

test("what an agent asks: shown whole to its person, answered once by them, and never by the agent or by somebody else", async () => {
  const input = { to: "ana@example.com", text: "hi" };
  double.state.approvals.a1 = {
    person: "octocat",
    view: pending({
      status: "approval-required",
      invocation: { tool: "send", input },
      elicitation: {
        message: "SERVER",
        requestedSchema: { type: "object", properties: {} },
        _meta: { persist: ["session"], charge: "1 USD" },
      },
    }),
  };
  const sessions = double.state.signIns;
  const seen = await api("GET", at("a1"), "octo");
  assert.deepEqual(seen.data, {
    status: "pending",
    approval: true,
    app: "Mail",
    tool: "send",
    input,
    terms: { charge: "1 USD" },
    fields: [] as Json[],
    remember: ["session"],
  });
  assert.equal(double.state.signIns, sessions + 1);

  const agent = await api("POST", at("a1"), "agent", { action: "accept" });
  assert.deepEqual([agent.status, agent.data.code], [403, "person_only"]);
  assert.equal(
    double.state.signIns,
    sessions + 1,
    "nobody was signed in for the agent",
  );
  assert.equal((await api("GET", at("a1"))).status, 401);
  for (const method of ["GET", "POST"])
    assert.deepEqual(
      (
        await api(
          method,
          at("a1"),
          "hubot",
          method === "POST" ? { action: "accept" } : undefined,
        )
      ).data,
      { status: "unavailable" },
    );
  for (const body of [
    { action: "yes" },
    { action: "accept", content: "x" },
    { action: "accept", remember: 1 },
    {},
  ])
    assert.equal(
      (await api("POST", at("a1"), "octo", body)).data.code,
      "bad_answer",
    );
  assert.equal(
    (await api("GET", at("a1", "sessionId=ses"), "octo")).status,
    404,
  );
  assert.deepEqual(double.state.answers, []);

  assert.deepEqual(
    (
      await api("POST", at("a1"), "octo", {
        action: "accept",
        remember: "session",
      })
    ).data,
    { status: "answered" },
  );
  assert.deepEqual(double.state.answers, [
    {
      person: "octocat",
      id: "a1",
      response: {
        action: "accept",
        content: {},
        _meta: { persist: "session" },
      },
    },
  ]);
  assert.deepEqual((await api("GET", at("a1"), "octo")).data, {
    status: "answered",
  });
});

test("a question with fields is asked with them; an answer it does not take can be given again; no is sent as no", async () => {
  double.state.approvals.a2 = {
    person: "octocat",
    view: pending({
      status: "elicitation-required",
      tool: { tool: "book" },
      elicitation: {
        message: "Which day?",
        requestedSchema: {
          type: "object",
          properties: { day: { type: "string", enum: ["Mon", "Tue"] } },
          required: ["day"],
        },
      },
    }),
  };
  const { data } = await api("GET", at("a2"), "octo");
  assert.deepEqual(
    [data.approval, data.message, data.tool, data.input],
    [false, "Which day?", "book", undefined],
  );
  assert.deepEqual(data.fields, [
    {
      name: "day",
      label: "day",
      hint: "",
      kind: "choice",
      required: true,
      options: [
        { value: "Mon", label: "Mon" },
        { value: "Tue", label: "Tue" },
      ],
    },
  ]);
  assert.equal(
    (
      await api("POST", at("a2"), "octo", {
        action: "accept",
        content: { bad: 1 },
      })
    ).data.code,
    "invalid_input",
  );
  await api("POST", at("a2"), "octo", {
    action: "decline",
    content: { day: "Mon" },
  });
  assert.deepEqual(double.state.answers.at(-1)!.response, {
    action: "decline",
  });
  // What cannot be shown whole is not shown as if it were all.
  double.state.approvals.a3 = {
    person: "octocat",
    view: pending({
      status: "elicitation-required",
      tool: { tool: "book" },
      elicitation: {
        message: "?",
        requestedSchema: { properties: { a: { type: "object" } } },
      },
    }),
  };
  assert.equal(
    (await api("GET", at("a3"), "octo")).data.code,
    "upstream_unavailable",
  );
});

test("a scheduled run that asks first is answered the same way, by its person alone", async () => {
  double.state.runs.r1 = {
    person: "octocat",
    view: pending({
      status: "approval-required",
      invocation: { tool: "digest", input: {} },
      elicitation: { requestedSchema: { type: "object", properties: {} } },
    }),
  };
  assert.equal(
    (await api("GET", "/tools/runs/r1", "octo")).data.tool,
    "digest",
  );
  assert.equal(
    (await api("GET", "/tools/runs/r1", "hubot")).data.status,
    "unavailable",
  );
  assert.equal(
    (await api("POST", "/tools/runs/r1", "agent", { action: "accept" })).data
      .code,
    "person_only",
  );
  assert.deepEqual(
    (await api("POST", "/tools/runs/r1", "octo", { action: "accept" })).data,
    { status: "answered" },
  );
  assert.deepEqual(double.state.answers.at(-1), {
    person: "octocat",
    id: "r1",
    response: { action: "accept", content: {} },
  });
});

test("a schedule that asks its person is looked at when it is due, by itself, and what waits is listed for them alone", async () => {
  const waiting = async (who: string) =>
    (await api("GET", "/tools/waiting", who)).data.waiting;
  assert.deepEqual(await waiting("octo"), []);
  assert.equal(
    double.state.looks,
    0,
    "nobody with such a schedule: nothing is asked there",
  );
  // Due ten seconds ago, so it is looked at as soon as it is known.
  const settings = {
    id: "sch_1",
    enabled: true,
    approvalMode: "browser",
    nextAt: new Date(Date.now() - 10_000).toISOString(),
  };
  double.state.schedules = [
    {
      name: "digest",
      scope: "user",
      timing: { kind: "every", milliseconds: 3_600_000 },
      settings,
    },
  ];
  assert.equal(
    (await api("GET", "/integrations/tools/apps/app_a", "octo")).status,
    200,
  );
  for (let i = 0; double.state.looks < 2 && i < 100; i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    double.state.looks,
    2,
    "read for the page, and by the gateway itself",
  );
  double.state.scheduled = [
    {
      id: "srun_1",
      scheduleId: "sch_1",
      status: "awaiting-approval",
      finishedAt: null,
    },
  ];
  assert.deepEqual(await waiting("octo"), [
    { run: "srun_1", app: "app_a", name: "Mail", schedule: "digest" },
  ]);
  assert.deepEqual(await waiting("hubot"), []);
  assert.deepEqual(
    [
      (await api("GET", "/tools/waiting", "agent")).data.code,
      (await api("GET", "/tools/waiting")).status,
    ],
    ["person_only", 401],
  );
  // Told not to ask any more: it is forgotten with the next read of its page.
  settings.approvalMode = "automatic";
  await api("GET", "/integrations/tools/apps/app_a", "octo");
  const { looks } = double.state;
  assert.deepEqual([await waiting("octo"), double.state.looks], [[], looks]);
});

test("the links the server hands people, and the services' way back, go on to the app", async () => {
  const to = async (p: string) => (await api("GET", p)).to;
  assert.equal(
    await to("/tools/open/mcp/approve/apr_1?sessionId=s&grantId=g"),
    `${APP}/approve/apr_1?sessionId=s&grantId=g`,
  );
  assert.equal(
    await to("/tools/open/org/acme/connections/con_1"),
    `${APP}/account/tools/con_1`,
  );
  assert.equal(
    await to("/tools/callback?code=c&state=s"),
    `${APP}/account/return?code=c&state=s`,
  );
  for (const p of [
    "/tools/open/elsewhere",
    "/tools/open/mcp/approve/%2e%2e",
    "/tools/open/org/acme/connections/a%2fb",
    "/tools/nothing",
  ])
    assert.equal((await api("GET", p)).status, 404, p);
});

test("a sign-in at a service is finished by the person who began it; a refusal there connects nothing; another person's is over", async () => {
  double.state.callbacks = { s1: { person: "octocat" } };
  const finish = (who: string | undefined, query?: string) =>
    api("POST", "/tools/callback", who, { query });
  assert.deepEqual((await finish("octo", "code=c&state=s1")).data, {
    ended: "connected",
    integration: "tools",
    connection: "con_1",
  });
  assert.equal(
    (await finish("octo", "error=access_denied&state=s1")).data.ended,
    "cancelled",
  );
  assert.equal(
    (await finish("octo", "error=server_error&state=s1")).data.ended,
    "failed",
  );
  for (const [who, query] of [
    ["hubot", "code=c&state=s1"],
    ["octo", "code=c&state=other"],
  ])
    assert.deepEqual(
      [(await finish(who, query)).status, (await finish(who, query)).data.code],
      [410, "sign_in_over"],
    );
  assert.equal(
    (await finish("octo", "x".repeat(9000))).data.code,
    "bad_callback",
  );
  assert.equal(
    (await finish("agent", "code=c&state=s1")).data.code,
    "person_only",
  );
});

test("which apps the person's agents have: every one, or a list of theirs that the server holds the agents' connection to", async () => {
  double.state.agents = [
    { id: "cli_1", person: "octocat", name: "A laptop" },
    { id: "cli_2", person: "octocat", name: `HQ on ${new URL(PUBLIC).host}` },
  ];
  const everyone = await api("GET", "/tools/agents", "octo");
  assert.deepEqual(everyone.data, {
    limited: false,
    apps: [
      { id: "app_a", name: "APP_A", on: true, ready: true },
      { id: "app_b", name: "APP_B", on: true, ready: true },
      { id: "app_c", name: "APP_C", on: true, ready: false },
    ],
    others: [{ id: "cli_1", name: "A laptop" }],
  });
  const on = (r: { data: Json }) =>
    r.data.apps
      .filter((a: { on: unknown }) => a.on)
      .map((a: { id: unknown }) => a.id);

  /** Holds the agents to `apps`, and reads what they have then. */
  const hold = async (apps: string[] | null) => {
    assert.equal(
      (await api("POST", "/tools/agents", "octo", { apps })).status,
      204,
    );
    return api("GET", "/tools/agents", "octo");
  };
  const some = await hold(["app_b"]);
  assert.deepEqual([some.data.limited, on(some)], [true, ["app_b"]]);
  const [list] = double.state.lists;
  assert.match(list!.id, /^hq-agents-/);
  assert.deepEqual(list!.policy.apps, [
    {
      app: "app_b",
      runsAs: [{ kind: "account", id: "acc_1" }],
      tools: { kind: "all" },
    },
  ]);
  // The agents' connection made now is tied to that list, by a consent of its own.
  const given = double.state.consents.length;
  assert.equal(
    (await api("POST", "/connect/team-tools/start", "octo")).status,
    200,
  );
  assert.equal(double.state.consents.length, given + 1);
  assert.deepEqual(JSON.parse(double.state.consents.at(-1)!.grant), {
    access: { kind: "connection", id: list!.id },
    mode: "browser",
  });

  // Another choice of some is the same list changed, so it holds at once.
  const more = await hold(["app_a", "app_b"]);
  assert.deepEqual(
    [on(more), double.state.lists.length],
    [["app_a", "app_b"], 1],
  );
  for (const apps of [["app_c"], ["app_nope"]])
    assert.deepEqual(
      [
        (await api("POST", "/tools/agents", "octo", { apps })).data.code,
        double.state.lists[0]!.policy.apps.length,
      ],
      ["invalid_input", 2],
    );
  for (const body of [
    {},
    { apps: "app_a" },
    { apps: ["app_a", "app_a"] },
    { apps: ["../x"] },
  ])
    assert.equal(
      (await api("POST", "/tools/agents", "octo", body)).data.code,
      "invalid_input",
    );

  // It is the person's: neither somebody else's nor for an agent of theirs to widen.
  assert.equal(
    (await api("GET", "/tools/agents", "hubot")).data.limited,
    false,
  );
  assert.equal(
    (await api("POST", "/tools/agents", "agent", { apps: null })).data.code,
    "person_only",
  );
  const all = await hold(null);
  assert.deepEqual([all.data.limited, double.state.lists], [false, []]);

  assert.equal(
    (await api("DELETE", "/tools/agents/cli_1", "octo")).status,
    204,
  );
  assert.deepEqual(double.state.revoked, [["octocat", "cli_1"]]);
});

test("a webhook made by hand: what to do at the service, that it was done, and that it is gone again", async () => {
  double.state.hooks = {
    whk_1: { person: "octocat", step: "configure", own: true },
    whk_2: { person: "octocat", step: "configure" },
  };
  const hook = (
    method: string,
    id: string,
    body?: { revision: string; values?: object; secret?: string },
    who = "octo",
  ) => api(method, `/tools/webhooks/app_a/${id}`, who, body);
  const address = `${double.url}/api/webhooks/app_a/whk_1`;
  const field = {
    name: "id",
    label: "id",
    hint: "",
    kind: "text",
    required: false,
  };
  assert.deepEqual((await hook("GET", "whk_1")).data, {
    step: "set",
    instructions: "Add it.",
    address,
    revision: "r1",
    fields: [field],
    secret: "sig-1",
  });
  assert.deepEqual((await hook("GET", "whk_2")).data.asksSecret, true);
  assert.deepEqual(
    [
      (await hook("GET", "whk_1", undefined, "hubot")).status,
      (await hook("GET", "whk_1", undefined, "agent")).data.code,
    ],
    [404, "person_only"],
  );
  assert.equal(
    (await hook("POST", "whk_1", { values: {}, revision: "old" })).data.code,
    "changed_meanwhile",
  );
  assert.equal(
    (await hook("POST", "whk_1", { values: { bad: 1 }, revision: "r1" })).data
      .code,
    "invalid_input",
  );
  assert.equal(
    (await hook("POST", "whk_1", { revision: "r1" })).data.code,
    "invalid_input",
  );
  assert.deepEqual(
    (
      await hook("POST", "whk_2", {
        values: { id: "7" },
        revision: "r1",
        secret: "given",
      })
    ).data,
    { step: "done" },
  );
  assert.deepEqual(double.state.hooks.whk_2.given, {
    revision: "r1",
    state: { id: "7" },
    secret: "given",
  });
  assert.equal((await hook("DELETE", "whk_1")).status, 204);
  assert.deepEqual((await hook("GET", "whk_1")).data, {
    step: "remove",
    address,
  });
  assert.deepEqual((await hook("POST", "whk_1/removed")).data, {
    step: "done",
  });
});

test("every session but a consent's is ended; a server that is down is said as that; no log line holds a session or a code", async () => {
  assert.equal(
    double.state.signIns - double.state.ended,
    8,
    "the connections' own",
  );
  double.state.down = true;
  assert.deepEqual(
    [
      (await api("GET", at("a1"), "octo")).status,
      (await api("GET", at("a1"), "octo")).data.code,
    ],
    [502, "upstream_unavailable"],
  );
  assert.notEqual(
    (await api("POST", "/connect/tools/start", "hubot")).status,
    200,
  );
  double.state.down = false;
  assert.match(
    srv.log,
    /"tools":"approval","login":"octocat","outcome":"accept"/,
  );
  assert.ok(!/session=|code-\d|ana@example/.test(srv.log));
});
