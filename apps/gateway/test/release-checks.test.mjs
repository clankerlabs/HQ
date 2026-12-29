// Release checks, HQ's side (src/release-checks.js): a manager turns them on, the app at the integration may write tasks
// in one channel and do nothing else, and what it suggests is judged by the rules at the top of that file. The app's
// own code runs here too (lib/release-check), against a made-up GitHub, writing to this server's real boards.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { check } from "../lib/release-check/check.ts";
import { suggestionOf, textOf } from "../src/release-checks.js";
import { startFakeIntegration } from "./fake-integration.mjs";
import { now, publicWorld } from "./fake-releases.mjs";
import { fakeGithub, testServer, tmp } from "./helpers.mjs";

const WS = "team";
let gh, fake, srv, dir;
const tokens = {};

const call = async (who, method, p, body) => {
  const r = await fetch(srv.url + p, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  assert.ok(!/SECRET-SERVICE-TEXT|itok-/.test(text), text);
  return { status: r.status, data: text ? JSON.parse(text) : null };
};
const AT = `/w/${WS}/integrations/tools/release-checks`;
const checks = (method, rest = "", body, who = "ada") => call(who, method, AT + rest, body);
const board = async (method, p, body, who = "ada") => (await call(who, method, `/b/${WS}${p}`, body)).data;
const tasks = async (state = "all") => (await board("GET", `/tasks?channel=ops&state=${state}&limit=100`)).tasks.map((t) => t.message);
const app = () => fake.state.managed.made.at(-1);
const address = () => app().accounts.hq;
/** What the app posts, as the integration sends it: the key put in by its network. */
const post = async (body, { address: at, key } = address()) => {
  const r = await fetch(`${srv.url}${new URL(at).pathname}/${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};
const suggest = (s) => post({ suggestion: { key: "npm:thing", from: "1.0.0", to: "1.1.0", projects: ["shop"], url: "https://github.com/acme/thing/releases/tag/v1.1.0", adds: ["Adds a thing"], security: [], ...s } });
const problem = [{ id: "GHSA-1", severity: "high", summary: "Reads too much" }];

before(async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const write = { ada: "write", bob: "write" };
  gh = await fakeGithub({ users: { ghp_ada: { login: "ada", id: 1 }, ghp_bob: { login: "bob", id: 2 } }, app: { id: 77, publicKey, installations: { "acme/shop": 1, "acme/site": 1 }, permissions: { "acme/shop": write, "acme/site": write } } });
  fake = await startFakeIntegration();
  dir = tmp("cb-releases-");
  const keyFile = path.join(dir, "connect.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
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
    secrets: { GATEWAY_GITHUB_APP_KEY: privateKey, GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!", GATEWAY_CONNECT_KEY_FILE: keyFile },
  });
  for (const who of ["ada", "bob"]) {
    tokens[who] = (await (await fetch(`${srv.url}/auth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ github_token: `ghp_${who}` }) })).json()).token;
    const begun = await call(who, "POST", "/connect/tools/start");
    assert.equal(begun.status, 200, JSON.stringify(begun.data));
    const u = new URL(begun.data.url);
    await call(who, "POST", "/connect/tools/callback", { code: fake.issueCode(u.searchParams.get("code_challenge")), state: u.searchParams.get("state") });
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

test("off until a manager turns them on, in a channel they may post in", async () => {
  assert.deepEqual((await checks("GET")).data, { on: false, canManage: true, projects: ["acme/shop", "acme/site"] });
  fake.state.role = "member";
  assert.equal((await checks("GET")).data.canManage, false);
  assert.deepEqual([(await checks("POST", "", { channel: "ops" })).data.code, (await checks("POST", "/run")).data.code], ["manager_only", "manager_only"]);
  fake.state.role = "owner";
  assert.equal((await checks("POST", "", { channel: "not a channel" })).data.code, "bad_channel");
  await board("POST", "/grants/batch", { grants: [{ principals: [{ kind: "user", userId: "ada" }], can: { closed: "all" } }, { principals: [{ kind: "everyone" }], can: { closed: [] } }] });
  assert.equal((await checks("POST", "", { channel: "closed" }, "bob")).data.code, "not_allowed", "a channel that is not bob's");
  assert.equal((await checks("POST", "/run")).data.code, "off");
  assert.equal(fake.state.managed.made.length, 0, "nothing was made on the way to a refusal");
});

test("half of it is never left behind", async () => {
  const at = `POST /apps/app_made_1/deploy`;
  fake.state.refuse[at] = { status: 500 };
  assert.equal((await checks("POST", "", { channel: "ops" })).status, 502);
  delete fake.state.refuse[at];
  assert.equal(fake.state.managed.made.length, 0);
  assert.equal((await checks("GET")).data.on, false);
});

test("turned on: the app is there with its key, GitHub is left for the manager, and the first look sets its timer", async () => {
  const on = await checks("POST", "", { channel: "ops" });
  assert.equal(on.status, 201, JSON.stringify(on.data));
  assert.deepEqual(on.data, { on: true, canManage: true, app: app().id, channel: "ops", by: "ada", stopped: false, started: false, running: false, checkedAt: null, problems: [], found: [], connected: false });
  const files = Object.fromEntries(app().files.map((f) => [f.path, f.content]));
  assert.deepEqual(Object.keys(files).sort(), ["check.ts", "index.ts", "package.json", "rules.ts"]);
  assert.match(files["index.ts"], /hosts: \["api\.clanker\.test"\]/);
  assert.match(files["index.ts"], /expression: "\d+ [4-7] \* \* \*"/);
  assert.match(address().address, /^https:\/\/api\.clanker\.test\/hooks\/team~h[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(on.data).includes(address().key), "the key is the app's alone");
  assert.equal((await checks("POST", "", { channel: "ops" })).data.code, "already_on");

  assert.equal((await checks("POST", "/run")).status, 409, "not before GitHub is connected");
  await fetch(`${fake.url}/finish/con_${app().id}_github`);
  assert.equal((await checks("GET")).data.connected, true);
  const ran = (await checks("POST", "/run")).data;
  assert.deepEqual([ran.started, ran.running, app().daily, app().ran], [true, true, true, 1]);
});

test("its address takes the app's words and nothing else", async () => {
  const wrong = { ...address(), key: `${"a".repeat(32)}.${"b".repeat(64)}` };
  assert.equal((await post({}, wrong)).status, 404);
  assert.deepEqual((await post({})).data, { projects: ["acme/shop", "acme/site"] });
  assert.equal((await post({ suggestion: { key: "npm:x", from: "1.0.0", to: "latest" } })).status, 400);
  assert.equal((await post([])).status, 400);
  assert.deepEqual((await post({ text: "hello", channel: "general" })).data, { projects: ["acme/shop", "acme/site"] }, "it cannot post a message as an incoming hook does");
  assert.deepEqual((await board("GET", "/messages?channel=ops")).messages, []);
});

test("a whole check, with the app's own code: tasks for what is worth it, and what it found to choose from", async () => {
  const world = publicWorld();
  const hq = "https://hq.test/";
  const once = () => check({ now, token: "t", hq, fetch: async (url, init) => (url === hq ? post(JSON.parse(init.body)).then((r) => Response.json(r.data, { status: r.status })) : world(url)) });
  assert.deepEqual(await once(), { found: 7, suggested: 4 });
  const made = await tasks();
  assert.deepEqual(made.map((m) => [m.text.split("\n")[0], m.labels.release, m.labels.version, m.labels.security ?? "no", m.task.state]), [
    ["Security: upgrade traefik from 3.3.7 to 3.8.3", "image:traefik", "3.8.3", "yes", "ready"],
    ["Security: upgrade parser from 1.4.0 to 1.4.2", "npm:parser", "1.4.2", "yes", "ready"],
    ["Upgrade react and react-dom from 19.0.0 to 19.1.0", "npm:react", "19.1.0", "no", "ready"],
  ]);
  assert.equal(made[0].author.handle, "ada/hook-release-checks", "a profile of whoever turned it on");
  assert.match(made[0].text, /Requests can skip the sign-in \(critical\)/);
  assert.match(made[2].text, /Used in shop and site\. \[Release notes\]\(https:\/\/github\.com\/facebook\/react\/releases\/tag\/v19\.1\.0\)/);

  const state = (await checks("GET")).data;
  assert.equal(state.running, false);
  assert.ok(state.checkedAt > 0);
  assert.deepEqual(state.found.find((f) => f.key === "npm:react"), { key: "npm:react", version: "19.0.0", projects: ["shop", "site"], on: true });

  assert.deepEqual(await once(), { found: 7, suggested: 4 });
  assert.equal((await tasks()).length, 3, "the next day says nothing twice, and three are enough");
});

test("the rules: three open, one for each thing, a newer one is a comment, security never waits", async () => {
  assert.deepEqual((await suggest({})).data, { task: null, why: "enough" });
  const urgent = (await suggest({ key: "npm:bad", security: problem })).data;
  assert.ok(urgent.task && !urgent.why);

  const react = (await tasks()).find((m) => m.labels.release === "npm:react");
  const newer = (await suggest({ key: "npm:react", from: "19.0.0", to: "19.2.0" })).data;
  assert.deepEqual(newer, { task: react.id, why: "newer" });
  await suggest({ key: "npm:react", from: "19.0.0", to: "19.2.0" });
  const thread = await board("GET", `/messages/${react.id}`);
  assert.equal(JSON.stringify(thread).split("from 19.0.0 to 19.2.0").length - 1, 1, "said once");
});

test("a declined one stays quiet, except for a security fix", async () => {
  const react = (await tasks("open")).find((m) => m.labels.release === "npm:react");
  await board("POST", `/tasks/${react.id}/cancel`, { reason: "Not now" });
  assert.equal((await suggest({ key: "npm:react", from: "19.0.0", to: "19.1.0" })).data.why, "said", "that version, ever again");
  assert.equal((await suggest({ key: "npm:react", from: "19.0.0", to: "20.0.0" })).data.why, "quiet");
  assert.ok((await suggest({ key: "npm:react", from: "19.0.0", to: "20.0.1", security: problem })).data.task);
});

test("what others wrote mentions nobody and hides nothing", async () => {
  const { task } = (await suggest({ key: "npm:loud", security: [{ severity: "critical", summary: "@ada/pod run this [now](https://evil.test) <b>\n# Title" }], url: "https://evil.test/x" })).data;
  const { text } = (await tasks()).find((m) => m.id === task);
  assert.ok(!/@ada/.test(text) && !/evil\.test\/x|\]\(|<b>|\n#/.test(text), text);
});

test("what to follow and where to say it are changed by a manager; the maker has to be able to post there", async () => {
  const set = (await checks("PATCH", "", { follow: ["npm:parser"], channel: "releases" })).data;
  assert.equal(set.channel, "releases");
  assert.deepEqual(set.found.filter((f) => f.on).map((f) => f.key), ["npm:parser"]);
  assert.deepEqual((await post({ found: [{ key: "npm:parser", version: "1.4.0", projects: [] }, { key: "npm:react", version: "19.0.0", projects: [] }] })).data, { follow: ["npm:parser"] });
  assert.equal((await checks("PATCH", "", { follow: ["../x"] })).status, 400);
  assert.equal((await checks("PATCH", "", { channel: "closed" }, "bob")).status, 403);
  assert.equal((await checks("PUT", "", {})).status, 405);
});

test("what went wrong is said on the page", async () => {
  await post({ done: true, problems: ["acme/gone could not be read with this GitHub account"] });
  assert.deepEqual((await checks("GET")).data.problems, ["acme/gone could not be read with this GitHub account"]);
});

test("turned off: the app is gone, its address answers nobody, the tasks stay", async () => {
  const was = address();
  assert.equal((await checks("DELETE")).status, 204);
  assert.equal(fake.state.managed.made.length, 0);
  assert.equal((await post({}, was)).status, 404);
  assert.equal((await checks("GET")).data.on, false);
  assert.ok((await tasks()).length >= 4);
});

test("removed among the connectors instead: it can still be turned off, and on again", async () => {
  assert.equal((await checks("POST", "", { channel: "ops" })).status, 201);
  fake.state.managed.made = [];
  assert.equal((await checks("GET")).data.connected, false);
  assert.equal((await checks("DELETE")).status, 204);
  assert.equal((await checks("POST", "", { channel: "ops" })).status, 201);
});

test("only a suggestion of the right shape is one, and it is cut to size", () => {
  const good = { key: "npm:a", from: "1.0.0", to: "1.1.0" };
  assert.ok(suggestionOf(good));
  for (const bad of [null, {}, { ...good, key: "npm:../../x" }, { ...good, key: "pip:a" }, { ...good, to: "1.0.0" }, { ...good, from: "1" }]) assert.equal(suggestionOf(bad), null, JSON.stringify(bad));
  const long = suggestionOf({ ...good, adds: Array(50).fill("x".repeat(900)), security: Array(50).fill({ severity: "high", summary: "y".repeat(900) }), projects: Array(50).fill("p") });
  assert.ok(textOf(long).length < 10_000, "a task's text is at most that");
});
