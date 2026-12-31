// Managing the apps of an integration (src/integrations) against the fake of fake-integration.ts, whose
// answers to a manager are fake-managed.ts: every page an integration's own administration would be opened for.
// What a manager may do is the integration's to say; here it is only passed on.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";
import { startFakeIntegration } from "./fake-integration.ts";
import { SIGN_IN_SERVERS, wayOf } from "../src/integrations/catalog.ts";

let gh: Awaited<ReturnType<typeof fakeGithub>>,
  managed: Awaited<ReturnType<typeof startFakeIntegration>>,
  other: Awaited<ReturnType<typeof startFakeIntegration>>,
  srv: Awaited<ReturnType<typeof testServer>>,
  dir: string,
  token: string;
const APP = "app_connector.github";

async function api(method: string, p: string, body?: unknown) {
  const r = await fetch(srv.url + p, {
    method,
    redirect: "manual",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  assert.ok(!/SECRET-SERVICE-TEXT|itok-/.test(text), text);
  return { status: r.status, data: text ? JSON.parse(text) : null };
}
const at = (p = "", name = "tools") => `/integrations/${name}${p}`;
const ok = async (method: string, p: string, body?: unknown, status = 200) => {
  const r = await api(method, p, body);
  assert.equal(r.status, status, JSON.stringify(r.data));
  return r.data;
};
const refusal = async (...a: Parameters<typeof api>) => {
  const r = await api(...a);
  return [r.status, r.data.code];
};
const sent = (fake: { calls: Json[] }, method: string) =>
  fake.calls.findLast((c) => c.method === method);
const m = () => managed.state.managed;

before(async () => {
  gh = await fakeGithub({ users: { ghp_ada: { login: "ada", id: 1001 } } });
  managed = await startFakeIntegration();
  other = await startFakeIntegration();
  // A service with a sign-in of its own, whose catalog app asks for a token.
  for (const fake of [managed, other])
    fake.state.catalog.push({
      id: "stripe",
      name: "Stripe",
      description: "Payments",
      auth: [{ method: "apiKey", kind: "secrets" }],
      icons: [] as Json[],
    });
  dir = tempDir("cb-manage-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", {
    mode: 0o600,
  });
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "ada",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      GATEWAY_APP_ORIGIN: "https://app.clanker.test",
      GATEWAY_CONNECT_SERVERS: JSON.stringify([
        managed.entry({ manage: true }),
        other.entry({ name: "other", label: "Other" }),
      ]),
    },
    secrets: {
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
      GATEWAY_CONNECT_KEY_FILE: keyFile,
    },
  });
  token = (
    await (
      await fetch(`${srv.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: "ghp_ada" }),
      })
    )
      .text()
      .then(JSON.parse)
  ).token;
  for (const [name, fake] of [
    ["tools", managed],
    ["other", other],
  ] as const) {
    const u = new URL((await ok("POST", `/connect/${name}/start`)).url);
    await ok("POST", `/connect/${name}/callback`, {
      code: fake.issueCode(u.searchParams.get("code_challenge")),
      state: u.searchParams.get("state"),
    });
  }
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await Promise.all([gh?.close(), managed?.close(), other?.close()]);
  rmSync(dir, { recursive: true, force: true });
});

test("only an integration that is declared to be managed here is: at another one each of these is a 404 that asks it nothing", async () => {
  assert.equal((await ok("GET", at())).manages, true);
  assert.equal((await ok("GET", at("", "other"))).manages, false);
  const n = other.calls.length;
  for (const [method, p, body] of [
    ["GET", `/apps/${APP}`],
    ["GET", `/apps/${APP}/code`],
    ["GET", "/groups"],
    ["GET", "/activity"],
    ["POST", "/servers", { name: "x", url: "https://x.test/mcp" }],
    ["POST", `/apps/${APP}/access`, {}],
  ] as [string, string, object?][])
    assert.deepEqual(
      await refusal(method, at(p, "other"), body),
      [404, "not_managed_here"],
      p,
    );
  assert.equal(other.calls.length, n);
});

test("the catalog says how an account is connected; a service people can sign in to by its own server is offered so, first", async () => {
  assert.deepEqual(
    [
      wayOf([{ kind: "oauth2" }]),
      wayOf([{ kind: "secrets" }, { kind: "oauth2" }]),
      wayOf([{ kind: "secrets" }]),
      wayOf([]),
      wayOf(undefined),
    ],
    ["sign-in", "either", "token", "none", null],
  );
  for (const url of SIGN_IN_SERVERS.values())
    assert.equal(new URL(url).protocol, "https:");
  const { entries } = await ok("GET", at("/catalog"));
  assert.deepEqual(
    entries.map((e: { id: unknown; way: unknown }) => [e.id, e.way]),
    [
      ["github", "sign-in"],
      ["notion_db", "sign-in"],
      ["weather", "token"],
      ["stripe", "sign-in"],
      ["stripe", "token"],
    ].map(([id, way], i) => [
      i === 3 ? SIGN_IN_SERVERS.get("stripe") : id,
      way,
    ]),
  );
  assert.equal(entries[3].url, SIGN_IN_SERVERS.get("stripe"));
  // At one that is not managed here there is no adding it by address, so it is not offered.
  assert.deepEqual(
    (await ok("GET", at("/catalog?search=stripe", "other"))).entries.map(
      (e: { way: unknown }) => e.way,
    ),
    ["token"],
  );
});

test("a server is added by its address, for everyone; one that wants a token, or is none, says so", async () => {
  const app = await ok(
    "POST",
    at("/servers"),
    { name: "Payments", url: "https://mcp.pay.test/mcp" },
    201,
  );
  assert.equal(app.name, "Payments");
  assert.deepEqual(m().access.get(app.id).audience, { kind: "everyone" });
  assert.deepEqual(
    await refusal("POST", at("/servers"), {
      name: "x",
      url: "https://token-only.test",
    }),
    [400, "needs_token"],
  );
  assert.deepEqual(
    await refusal("POST", at("/servers"), {
      name: "x",
      url: "https://nothing-there.test",
    }),
    [400, "unusable_server"],
  );
  const n = managed.calls.length;
  for (const body of [
    { name: "x", url: "http://plain.test" },
    { name: "", url: "https://a.test" },
    { name: "x", url: "nope" },
    {},
  ])
    assert.deepEqual(await refusal("POST", at("/servers"), body), [
      400,
      "bad_server",
    ]);
  assert.ok(
    managed.calls.slice(n).every((c) => c.method === "GET"),
    "none was tried",
  );
});

test("an app from the catalog is everyone's from the start, and a manager keeps it to groups or to whoever added it", async () => {
  await ok("POST", at("/apps"), { entry: "github", name: "GitHub" }, 201);
  const app = await ok("GET", at(`/apps/${APP}`));
  assert.deepEqual(
    [app.canManage, app.access.who, app.groups],
    [true, "everyone", [{ id: "grp_1", name: "Design" }]],
  );
  const { access } = await ok("POST", at(`/apps/${APP}/access`), {
    who: "groups",
    groups: ["grp_1"],
    revision: app.access.revision,
  });
  assert.deepEqual([access.who, access.groups], ["groups", ["grp_1"]]);
  assert.deepEqual(
    await refusal("POST", at(`/apps/${APP}/access`), {
      who: "everyone",
      revision: app.access.revision,
    }),
    [409, "upstream_conflict"],
    "it changed since that was read",
  );
  for (const body of [
    { who: "all", revision: "a1" },
    { who: "groups", groups: [], revision: "a1" },
    { who: "everyone" },
  ])
    assert.deepEqual(await refusal("POST", at(`/apps/${APP}/access`), body), [
      400,
      "invalid_input",
    ]);
  assert.equal(
    (
      await ok("POST", at(`/apps/${APP}/access`), {
        who: "creator",
        revision: access.revision,
      })
    ).access.who,
    "creator",
  );
  assert.deepEqual(m().access.get(APP).audience, { kind: "private" });
});

test("a member sees an app without what only a manager decides, and is refused what is", async () => {
  managed.state.role = "member";
  try {
    const app = await ok("GET", at(`/apps/${APP}`));
    assert.deepEqual([app.canManage, app.groups], [false, undefined]);
    assert.deepEqual(
      await refusal("POST", at(`/apps/${APP}/access`), {
        who: "everyone",
        revision: app.access.revision,
      }),
      [403, "manager_only"],
    );
    assert.equal((await ok("GET", at(`/apps/${APP}/code`))).canEdit, false);
  } finally {
    managed.state.role = "owner";
  }
});

test("schedules: the app's own and the person's are told apart by what the app says; one never turned on would ask", async () => {
  const of = (app: { schedules: Json[] }, name: string) =>
    app.schedules.find((s) => s.name === name);
  const app = await ok("GET", at(`/apps/${APP}`));
  assert.deepEqual(of(app, "syncEveryHour"), {
    name: "syncEveryHour",
    shared: true,
    on: false,
    ask: false,
    every: 3_600_000,
    nextAt: null,
    running: false,
    waiting: null,
    needsAccount: false,
  });
  assert.deepEqual(of(app, "dailyDigest"), {
    name: "dailyDigest",
    shared: false,
    on: false,
    ask: true,
    cron: "30 9 * * *",
    timezone: "America/Sao_Paulo",
    nextAt: null,
    running: false,
    waiting: null,
    needsAccount: false,
  });
  const set = (name: string, body: { on: boolean; ask?: boolean }) =>
    ok("POST", at(`/apps/${APP}/schedules/${name}`), body);
  assert.equal(
    of(await set("syncEveryHour", { on: true }), "syncEveryHour")!.on,
    true,
  );
  assert.deepEqual(sent(managed, "PATCH")!.body, {
    enabled: true,
    scope: "app",
  });
  assert.equal(
    of(await set("dailyDigest", { on: true, ask: false }), "dailyDigest")!.ask,
    false,
  );
  assert.deepEqual(sent(managed, "PATCH")!.body, {
    enabled: true,
    approvalMode: "automatic",
  });
  assert.deepEqual(
    of(
      await ok("POST", at(`/apps/${APP}/schedules/syncEveryHour/run`)),
      "syncEveryHour",
    )!.last,
    { status: "succeeded", at: "2026-12-02T12:00:00.000Z" },
  );
  m().scheduled.unshift({
    id: "srun_ask",
    scheduleId: "sch_dailyDigest",
    status: "awaiting-approval",
    finishedAt: null,
  });
  assert.equal(
    of(await ok("GET", at(`/apps/${APP}`)), "dailyDigest")!.waiting,
    "srun_ask",
  );
  // The timers of every app in one list, for the page that starts and stops them.
  const all = (await ok("GET", at("/schedules"))).schedules.filter(
    (s: { app: unknown }) => s.app === APP,
  );
  assert.deepEqual(
    all.map((s: { name: unknown; on: unknown; waiting: unknown }) => [
      s.name,
      s.on,
      s.waiting,
    ]),
    [
      ["dailyDigest", true, "srun_ask"],
      ["syncEveryHour", true, null],
    ],
  );
  assert.deepEqual(
    await refusal("POST", at(`/apps/${APP}/schedules/dailyDigest`), {
      on: "yes",
    }),
    [400, "invalid_input"],
  );
});

test("webhooks: its settings, what was made of them, and what a change leaves to be removed at the service", async () => {
  const [hook, ...rest] = (await ok("GET", at(`/apps/${APP}`))).webhooks;
  assert.deepEqual(
    [hook, rest],
    [
      {
        name: "issueEvents",
        account: "acc_hooks",
        accountLabel: "Acme team",
        settings: {
          fields: [
            {
              name: "project",
              label: "project",
              hint: "",
              kind: "text",
              required: true,
            },
          ],
        },
      },
      [],
    ],
  );
  const settings = (values: object | string, account = "acc_hooks") =>
    api("POST", at(`/apps/${APP}/webhooks/issueEvents/settings`), {
      account,
      values,
    });
  const first = (await settings({ project: "one" })).data.webhooks;
  assert.deepEqual(
    [
      first.length,
      first[0].id,
      first[0].status,
      first[0].settings.fields[0].value,
    ],
    [1, "whk_1", "setup-required", "one"],
  );
  const second = (await settings({ project: "two" })).data.webhooks;
  assert.deepEqual(
    second.map((h: { id: unknown; status: unknown; settings: unknown }) => [
      h.id,
      h.status,
      h.settings === null,
    ]),
    [
      ["whk_2", "setup-required", false],
      ["whk_1", "disabled", true],
    ],
    "the one in force first, and the old one is still to be removed",
  );
  m().hooks[1]!.failure = "SECRET-SERVICE-TEXT";
  assert.equal((await ok("GET", at(`/apps/${APP}`))).webhooks[0].failed, true);
  assert.equal(
    (await ok("POST", at(`/apps/${APP}/webhooks/whk_2/retry`))).webhooks[0]
      .status,
    "active",
  );
  assert.equal((await settings({}, "acc_nope")).status, 404);
  assert.equal((await settings("x")).data.code, "invalid_input");
});

test("an app whose account is not there yet has nothing to say of either, and still opens", async () => {
  m().undeclared = true;
  const app = await ok("GET", at(`/apps/${APP}`));
  m().undeclared = false;
  assert.deepEqual([app.schedules, app.webhooks], [[], []]);
});

test("code: read, changed and put to use; what does not build stays saved, says why, and changes nothing in use; an old version comes back", async () => {
  const code = await ok("GET", at(`/apps/${APP}/code`));
  assert.deepEqual(
    [
      code.revision,
      code.canEdit,
      code.files.map((f: { path: unknown; text: unknown }) => [
        f.path,
        f.text === null,
      ]),
    ],
    [
      "c1",
      true,
      [
        ["index.ts", false],
        ["logo.png", true],
      ],
    ],
  );
  const save = (content: string, revision: string, p = "index.ts") =>
    api("POST", at(`/apps/${APP}/code`), { revision, path: p, content });
  const good = (await save("export default 2;\n", "c1")).data;
  assert.deepEqual(
    [
      good.live,
      good.problem,
      good.code.versions.map((v: { id: unknown; live: unknown }) => [
        v.id,
        v.live,
      ]),
    ],
    [
      true,
      undefined,
      [
        ["dep_2", true],
        ["dep_1", false],
      ],
    ],
  );
  assert.deepEqual(sent(managed, "POST")!.path.endsWith("/deploy"), true);
  assert.deepEqual(
    m().files[1],
    { path: "logo.png", content: "iVBOR", encoding: "base64" },
    "a file that is not text goes back as it came",
  );
  const bad = (await save("export default {{", "c2")).data;
  assert.deepEqual(
    [bad.live, bad.problem, bad.code.files[0].text, bad.code.versions[0].live],
    [false, "index.ts:1:17: Expected identifier", "export default {{", true],
  );
  assert.deepEqual(
    [(await save("x", "c2")).status, (await save("x", "c2")).data.code],
    [409, "changed_meanwhile"],
  );
  assert.equal((await save("x", "c3", "new.ts")).status, 404);
  assert.deepEqual(
    (await ok("POST", at(`/apps/${APP}/versions/dep_1`))).versions.map(
      (v: { live: unknown }) => v.live,
    ),
    [false, true],
  );
  // Code is longer than any other body here, and still bounded.
  assert.equal((await save("a".repeat(200_000), "c3")).status, 200);
  assert.equal((await save("a".repeat(600_000), "c4")).status, 413);
});

test("what was used, a page at a time, in the person's words and none of the call's own values", async () => {
  const page = await ok("GET", at("/activity"));
  assert.deepEqual(page, {
    calls: [
      {
        id: "call_2",
        at: "2026-12-02T10:00:00.000Z",
        app: "Mail",
        tool: "send",
        who: "Ada",
        status: "failed",
      },
    ],
    next: "next_1",
  });
  assert.deepEqual(
    (await ok("GET", at(`/activity?cursor=${page.next}`))).calls.map(
      (c: { id: unknown }) => c.id,
    ),
    ["call_1"],
  );
  assert.deepEqual(
    (await ok("GET", at("/activity?status=succeeded"))).calls.map(
      (c: { id: unknown }) => c.id,
    ),
    ["call_1"],
  );
  assert.equal(
    (await ok("GET", at("/activity?status=bogus"))).calls.length,
    1,
    "a status nobody has is not asked for",
  );
});

test("groups: made, changed and removed, of the people who are there; the first administrator of this host's own server is nobody", async () => {
  const all = await ok("GET", at("/groups"));
  assert.deepEqual(
    [all.people, all.groups],
    [
      [
        { id: "usr_ada", name: "Ada" },
        { id: "usr_first", name: "First" },
      ],
      [{ id: "grp_1", name: "Design", people: ["usr_ada"], revision: "g1" }],
    ],
  );
  const made = await ok(
    "POST",
    at("/groups"),
    { name: "Sales", people: [] },
    201,
  );
  const changed = await ok("POST", at(`/groups/${made.id}`), {
    name: "Sales team",
    people: ["usr_ada"],
    revision: made.revision,
  });
  assert.deepEqual([changed.name, changed.people], ["Sales team", ["usr_ada"]]);
  assert.deepEqual(
    await refusal("POST", at(`/groups/${made.id}`), {
      name: "x",
      people: [] as Json[],
      revision: made.revision,
    }),
    [409, "upstream_conflict"],
  );
  assert.deepEqual(
    await refusal("POST", at("/groups"), { name: "", people: [] }),
    [400, "invalid_input"],
  );
  await ok("DELETE", at(`/groups/${made.id}`), undefined, 204);
  assert.deepEqual(
    m().groups.map((g) => g.id),
    ["grp_1"],
  );
});

test("each change is one audit line with who made it, and no line holds what was written", () => {
  const lines = srv.log
    .split("\n")
    .filter((l) => l.startsWith('{"integration":'));
  for (const what of [
    "server_added",
    "app_added",
    "access_changed",
    "schedule_on",
    "schedule_run",
    "webhook_set",
    "webhook_retried",
    "code_live",
    "code_not_built",
    "version_changed",
    "group_made",
    "group_changed",
    "group_removed",
  ])
    assert.ok(
      lines.some(
        (l) => JSON.parse(l).outcome === what && JSON.parse(l).login === "ada",
      ),
      what,
    );
  assert.ok(!/export default|Sales|itok-/.test(srv.log));
});
