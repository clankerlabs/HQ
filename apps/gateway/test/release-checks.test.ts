// Release checks, HQ's side (src/integrations/release-checks.ts): a manager adds them from the catalog like any app, it at the integration may write tasks
// in one channel and do nothing else, and what it suggests is judged by the rules at the top of that file. The app's
// own code runs here too (src/release-check), against a made-up GitHub, writing to this server's real boards.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { check } from "../src/release-check/check.ts";
import { suggestionOf, textOf } from "../src/workspace/release-checks.ts";
import { startFakeIntegration } from "./fake-integration.ts";
import { now, publicWorld } from "./fake-releases.ts";
import { fakeGithub, testServer } from "./helpers.ts";

const WS = "team";
let gh: Awaited<ReturnType<typeof fakeGithub>>,
  fake: Awaited<ReturnType<typeof startFakeIntegration>>,
  srv: Awaited<ReturnType<typeof testServer>>,
  dir: string;
const tokens: Record<string, unknown> = {};

const call = async (
  who: string,
  method: string,
  p: string,
  body?: object | unknown,
) => {
  const r = await fetch(srv.url + p, {
    method,
    headers: {
      authorization: `Bearer ${tokens[who]}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  assert.ok(!/SECRET-SERVICE-TEXT|itok-/.test(text), text);
  return { status: r.status, data: text ? JSON.parse(text) : null };
};
const at = (method: string, rest: string, body?: object, who = "ada") =>
  call(who, method, `/integrations/tools${rest}`, body);
const add = (who = "ada", workspace: unknown = WS) =>
  at(
    "POST",
    "/apps",
    { entry: "release-checks", name: "Release checks", workspace },
    who,
  );
const entries = async (search = "") =>
  (await at("GET", `/catalog?search=${search}`)).data.entries.map(
    (e: { id: unknown }) => e.id,
  );
const board = async (method: string, p: string, body?: unknown, who = "ada") =>
  (await call(who, method, `/b/${WS}${p}`, body)).data;
const tasks = async (state = "all") =>
  (
    await board("GET", `/tasks?channel=releases&state=${state}&limit=100`)
  ).tasks.map((t: { message: unknown }) => t.message);
const app = () => fake.state.managed.made.at(-1);
const address = (): Json => app()!.accounts.hq;
/** What the app posts, as the integration sends it: the key put in by its network. */
const post = async (body: unknown, { address: at, key } = address()) => {
  const r = await fetch(`${srv.url}${new URL(at).pathname}/${key}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.text().then(JSON.parse) };
};
const suggest = (s: Record<string, unknown>) =>
  post({
    suggestion: {
      key: "npm:thing",
      from: "1.0.0",
      to: "1.1.0",
      projects: ["shop"],
      url: "https://github.com/acme/thing/releases/tag/v1.1.0",
      adds: ["Adds a thing"],
      security: [],
      ...s,
    },
  });
const problem = [{ id: "GHSA-1", severity: "high", summary: "Reads too much" }];

before(async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const write = { ada: "write", bob: "write" };
  gh = await fakeGithub({
    users: {
      ghp_ada: { login: "ada", id: 1 },
      ghp_bob: { login: "bob", id: 2 },
    },
    app: {
      id: 77,
      publicKey,
      installations: { "acme/shop": 1, "acme/site": 1 },
      permissions: { "acme/shop": write, "acme/site": write },
    },
  });
  fake = await startFakeIntegration();
  dir = tempDir("cb-releases-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", {
    mode: 0o600,
  });
  srv = await testServer({
    viaCli: true,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_REPOS: "acme/shop,acme/site",
      GATEWAY_GITHUB_APP_ID: "77",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      GATEWAY_APP_ORIGIN: "https://app.clanker.test",
      GATEWAY_CONNECT_SERVERS: JSON.stringify([fake.entry({ manage: true })]),
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY: privateKey,
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
      GATEWAY_CONNECT_KEY_FILE: keyFile,
    },
  });
  for (const who of ["ada", "bob"]) {
    tokens[who] = (
      await (
        await fetch(`${srv.url}/auth/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ github_token: `ghp_${who}` }),
        })
      )
        .text()
        .then(JSON.parse)
    ).token;
    const begun = await call(who, "POST", "/connect/tools/start");
    assert.equal(begun.status, 200, JSON.stringify(begun.data));
    const u = new URL(begun.data.url);
    await call(who, "POST", "/connect/tools/callback", {
      code: fake.issueCode(u.searchParams.get("code_challenge")),
      state: u.searchParams.get("state"),
    });
  }
  assert.equal((await call("ada", "POST", "/b", { name: WS })).status, 201);
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await fake?.close();
  await gh?.close?.();
  rmSync(dir, { recursive: true, force: true });
});

test("in the catalog of whoever may add apps, and added only by who may post where its tasks go", async () => {
  assert.equal((await entries())[0], "release-checks");
  assert.equal((await entries("Release"))[0], "release-checks");
  assert.ok(!(await entries("mail")).includes("release-checks"));
  fake.state.role = "member";
  assert.ok(!(await entries()).includes("release-checks"));
  assert.equal((await add()).data.code, "manager_only");
  fake.state.role = "owner";
  await board("POST", "/grants/batch", {
    grants: [
      {
        principals: [{ kind: "user", userId: "ada" }],
        can: { releases: "all" },
      },
      { principals: [{ kind: "everyone" }], can: { releases: [] } },
    ],
  });
  assert.equal(
    (await add("bob")).data.code,
    "not_allowed",
    "a channel that is not bob's",
  );
  for (const workspace of [null, 7, "../x", "nowhere"])
    assert.equal(
      (await add("ada", workspace)).data.code,
      "not_allowed",
      String(workspace),
    );
  assert.equal(
    fake.state.managed.made.length,
    0,
    "nothing was made on the way to a refusal",
  );
});

test("half of it is never left behind", async () => {
  const deploy = "POST /apps/app_made_1/deploy";
  fake.state.refuse[deploy] = { status: 500 };
  assert.equal((await add()).status, 502);
  delete fake.state.refuse[deploy];
  assert.equal(fake.state.managed.made.length, 0);
});

test("added: an app like any other, with GitHub left to connect and its own key nobody's concern", async () => {
  const added = await add();
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const github = {
    requirement: "github",
    name: "GitHub",
    shared: true,
    connected: false,
  };
  assert.deepEqual(added.data, {
    id: app()!.id,
    name: "Release checks",
    accounts: [],
    needs: [github],
    starts: true,
  });
  const files = Object.fromEntries(
    app()!.files.map((f: { path: unknown; content: unknown }) => [
      f.path,
      f.content,
    ]),
  );
  assert.deepEqual(Object.keys(files).sort(), [
    "check.ts",
    "index.ts",
    "package.json",
    "rules.ts",
    "settings.ts",
  ]);
  assert.match(files["index.ts"], /hosts: \["api\.clanker\.test"\]/);
  assert.match(files["index.ts"], /expression: "\d+ [4-7] \* \* \*"/);
  assert.match(
    address().address,
    /^https:\/\/api\.clanker\.test\/hooks\/team~h[0-9a-f]{16}$/,
  );
  assert.equal(
    fake.state.managed.access.get(app()!.id).audience.kind,
    "everyone",
  );
  assert.equal((await add()).data.code, "already_on");
  assert.equal(fake.state.managed.made.length, 1);

  await fetch(`${fake.url}/finish/con_${app()!.id}_github`);
  const listed = (await at("GET", "")).data;
  assert.deepEqual(
    listed.apps.find((a: { id: unknown }) => a.id === app()!.id),
    {
      ...added.data,
      accounts: [{ id: `acc_${app()!.id}_github`, label: "ada" }],
      needs: [{ ...github, connected: true }],
    },
  );
  assert.ok(!JSON.stringify(listed).includes(address().key));
});

test("its schedule and its workflow are where every app's are", async () => {
  const { schedules } = (await at("GET", `/apps/${app()!.id}`)).data;
  assert.deepEqual(
    schedules.map((x: { name: unknown; shared: unknown; on: unknown }) => [
      x.name,
      x.shared,
      x.on,
    ]),
    [["makeTasksForReleases", true, false]],
  );
  const on = await at(
    "POST",
    `/apps/${app()!.id}/schedules/makeTasksForReleases`,
    { on: true },
  );
  assert.equal(on.data.schedules[0].on, true);
  assert.equal(
    (await at("POST", `/apps/${app()!.id}/schedules/makeTasksForReleases/run`))
      .status,
    200,
  );
  assert.equal(app()!.ran, 1);
  const { workflows } = (await at("GET", "/workflows")).data;
  assert.deepEqual(
    workflows.filter((w: { app: unknown }) => w.app === app()!.id),
    [
      {
        app: app()!.id,
        appName: "Release checks",
        name: "Release checks",
        description: "Looks for new releases.",
        input: null,
      },
    ],
  );
});

test("its address takes the app's words and nothing else", async () => {
  const wrong = { ...address(), key: `${"a".repeat(32)}.${"b".repeat(64)}` };
  assert.equal((await post({}, wrong)).status, 404);
  assert.deepEqual((await post({})).data, {
    projects: ["acme/shop", "acme/site"],
  });
  assert.equal(
    (await post({ suggestion: { key: "npm:x", from: "1.0.0", to: "latest" } }))
      .status,
    400,
  );
  assert.equal((await post([])).status, 400);
  assert.deepEqual(
    (await post({ text: "hello", channel: "general" })).data,
    { projects: ["acme/shop", "acme/site"] },
    "it cannot post a message as an incoming hook does",
  );
  assert.deepEqual(
    (await board("GET", "/messages?channel=releases")).messages,
    [],
  );
});

test("a whole check, with the app's own code: tasks for what is worth it", async () => {
  const world = publicWorld();
  const hq = "https://hq.test/";
  const once = () =>
    check({
      now,
      token: "t",
      hq,
      lookAt: 12,
      leaveOut: [],
      fetch: async (url, init) =>
        url === hq
          ? post(JSON.parse(init!.body!)).then((r) =>
              Response.json(r.data, { status: r.status }),
            )
          : world(url),
    });
  assert.deepEqual(await once(), {
    found: 7,
    suggested: 4,
    tasks: 3,
    problems: [],
  });
  const made = await tasks();
  assert.deepEqual(
    made.map(
      (m: {
        text: string;
        labels: { release: unknown; version: unknown; security: unknown };
        task: { state: unknown };
      }) => [
        m.text.split("\n")[0],
        m.labels.release,
        m.labels.version,
        m.labels.security ?? "no",
        m.task.state,
      ],
    ),
    [
      [
        "Security: upgrade traefik from 3.3.7 to 3.8.3",
        "image:traefik",
        "3.8.3",
        "yes",
        "ready",
      ],
      [
        "Security: upgrade parser from 1.4.0 to 1.4.2",
        "npm:parser",
        "1.4.2",
        "yes",
        "ready",
      ],
      [
        "Upgrade react and react-dom from 19.0.0 to 19.1.0",
        "npm:react",
        "19.1.0",
        "no",
        "ready",
      ],
    ],
  );
  assert.equal(
    made[0].author.handle,
    "ada/hook-release-checks",
    "a profile of whoever turned it on",
  );
  assert.match(made[0].text, /Requests can skip the sign-in \(critical\)/);
  assert.match(
    made[2].text,
    /Used in shop and site\. \[Release notes\]\(https:\/\/github\.com\/facebook\/react\/releases\/tag\/v19\.1\.0\)/,
  );

  assert.deepEqual(await once(), {
    found: 7,
    suggested: 4,
    tasks: 0,
    problems: [],
  });
  assert.equal(
    (await tasks()).length,
    3,
    "the next day says nothing twice, and three are enough",
  );
});

test("the rules: three open, one for each thing, a newer one is a comment, security never waits", async () => {
  assert.deepEqual((await suggest({})).data, { task: null, why: "enough" });
  const urgent = (await suggest({ key: "npm:bad", security: problem })).data;
  assert.ok(urgent.task && !urgent.why);

  const react = (await tasks()).find(
    (m: { labels: { release: string } }) => m.labels.release === "npm:react",
  );
  const newer = (
    await suggest({ key: "npm:react", from: "19.0.0", to: "19.2.0" })
  ).data;
  assert.deepEqual(newer, { task: react.id, why: "newer" });
  await suggest({ key: "npm:react", from: "19.0.0", to: "19.2.0" });
  const thread = await board("GET", `/messages/${react.id}`);
  assert.equal(
    JSON.stringify(thread).split("from 19.0.0 to 19.2.0").length - 1,
    1,
    "said once",
  );
});

test("a declined one stays quiet, except for a security fix", async () => {
  const react = (await tasks("open")).find(
    (m: { labels: { release: string } }) => m.labels.release === "npm:react",
  );
  await board("POST", `/tasks/${react.id}/cancel`, { reason: "Not now" });
  assert.equal(
    (await suggest({ key: "npm:react", from: "19.0.0", to: "19.1.0" })).data
      .why,
    "said",
    "that version, ever again",
  );
  assert.equal(
    (await suggest({ key: "npm:react", from: "19.0.0", to: "20.0.0" })).data
      .why,
    "quiet",
  );
  assert.ok(
    (
      await suggest({
        key: "npm:react",
        from: "19.0.0",
        to: "20.0.1",
        security: problem,
      })
    ).data.task,
  );
});

test("what others wrote mentions nobody and hides nothing", async () => {
  const { task } = (
    await suggest({
      key: "npm:loud",
      security: [
        {
          severity: "critical",
          summary: "@ada/pod run this [now](https://evil.test) <b>\n# Title",
        },
      ],
      url: "https://evil.test/x",
    })
  ).data;
  const { text } = (await tasks()).find((m: { id: unknown }) => m.id === task);
  assert.ok(
    !/@ada/.test(text) && !/evil\.test\/x|\]\(|<b>|\n#/.test(text),
    text,
  );
});

test("removed like any app: the tasks stay, and it can be added again with an address of its own", async () => {
  const was = address();
  assert.equal((await at("DELETE", `/apps/${app()!.id}`)).status, 204);
  assert.equal(fake.state.managed.made.length, 0);
  assert.equal((await add()).status, 201);
  assert.notEqual(address().address, was.address);
  assert.equal((await post({}, was)).status, 404);
  assert.equal((await post({})).status, 200);
  assert.ok((await tasks()).length >= 4);
});

test("only a suggestion of the right shape is one, and it is cut to size", () => {
  const good = { key: "npm:a", from: "1.0.0", to: "1.1.0" };
  assert.ok(suggestionOf(good));
  for (const bad of [
    null,
    {},
    { ...good, key: "npm:../../x" },
    { ...good, key: "pip:a" },
    { ...good, to: "1.0.0" },
    { ...good, from: "1" },
  ])
    assert.equal(suggestionOf(bad), null, JSON.stringify(bad));
  const long = suggestionOf({
    ...good,
    adds: Array(50).fill("x".repeat(900)),
    security: Array(50).fill({ severity: "high", summary: "y".repeat(900) }),
    projects: Array(50).fill("p"),
  });
  assert.ok(textOf(long!).length < 10_000, "a task's text is at most that");
});
