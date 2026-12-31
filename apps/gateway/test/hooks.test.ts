// Incoming hooks: a linked app posts into one channel of the workspace's board
// through a secret URL. Runs an open server (`?as=<id>` names who is acting; on
// the board, the bearer is the name); the ingress itself takes no identity at all.
// The server is started through the CLI, as a host runs it.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { sleep, tempDir } from "@clankerlabs/common/testing";
import { cliRunner, client, testServer } from "./helpers.ts";
import { sameHex } from "../src/shared/encoding.ts";
import { HOOK_RATE_MAX } from "../src/workspace/hooks.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
let api: ReturnType<typeof client>;
before(async () => {
  srv = await testServer({
    viaCli: true,
    secrets: {
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    },
  });
  api = client(srv.url, "hookws");
  // The workspace's board: alice makes it (and so manages it); everyone else is on it.
  assert.equal(
    (await board("alice", "POST", "", { name: "hookws" }, "/b")).status,
    201,
  );
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

const as = (id: string) => ({
  get: (p: string) => api("GET", `${p}${p.includes("?") ? "&" : "?"}as=${id}`),
  post: (p: string, b = {}) => api("POST", `${p}?as=${id}`, b),
  del: (p: string) => api("DELETE", `${p}?as=${id}`),
});
const alice = as("alice");
const bob = as("bob");

// The board, as `who`: `board("alice", "GET", "/messages?channel=x")`.
async function board(
  who: string,
  method: string,
  p: string,
  body?: unknown,
  base = "/b/hookws",
  server = srv,
) {
  const r = await fetch(`${server.url}${base}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${who}`,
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
}
const messagesIn = async (channel: string, who = "alice") =>
  (
    await board(
      who,
      "GET",
      `/messages?channel=${encodeURIComponent(channel)}&limit=200`,
    )
  ).data.messages;
// Keeps a path to its maker (and whoever manages the board): everyone else is shut out of it.
const closeTo = (who: string, pattern: string) =>
  board("alice", "POST", "/grants/batch", {
    grants: [
      {
        principals: [{ kind: "user", userId: who }],
        can: { [pattern]: "all" },
      },
      { principals: [{ kind: "everyone" }], can: { [pattern]: [] } },
    ],
  });

const secretOf = (url: string) => url.split("/").pop();
const FORGED = `${"a".repeat(32)}.${"b".repeat(64)}`; // the right shape, not our MAC
const ingress = (
  url: string,
  body?: unknown,
  { raw = false, method = "POST", headers = {} } = {},
) =>
  fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: raw
      ? (body as BodyInit)
      : body === undefined
        ? undefined
        : JSON.stringify(body),
  });
const idOf = (url: string) =>
  decodeURIComponent(new URL(url).pathname.split("/")[2]!);

async function newHook(channel: string, name = "ci") {
  const cid = channel; // a board channel is its path, and appears with its first post
  const r = await alice.post("/hooks", { channel: cid, name });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { cid, hook: r.data };
}

test("constant-time comparison answers equal and unequal hashes", () => {
  const hash = "ab12".repeat(16);
  assert.equal(sameHex(hash, hash), true);
  assert.equal(sameHex(hash, hash.replace(/2$/, "3")), false);
  assert.equal(sameHex(hash, hash.slice(1)), false);
  assert.equal(sameHex("not a hash", "not a hash"), false);
});

test("create: its maker gets the URL once; list and revoke never show a secret", async () => {
  const { cid, hook } = await newHook("deploys", "Deploy bot");
  assert.deepEqual(Object.keys(hook).sort(), ["channel", "id", "name", "url"]);
  assert.equal(hook.channel, cid);
  assert.equal(hook.name, "Deploy bot");
  assert.match(
    hook.url,
    /^http:\/\/127\.0\.0\.1:\d+\/hooks\/hookws~h[0-9a-f]{16}\/[0-9a-f]{32}\.[0-9a-f]{64}$/,
  );
  assert.equal(idOf(hook.url), hook.id);

  // a channel may be written the way people say it
  const byName = await alice.post("/hooks", {
    channel: "#deploys",
    name: "second",
  });
  assert.equal(byName.status, 201);

  let r = await alice.get("/hooks");
  assert.equal(r.status, 200);
  const mine = r.data.hooks.find((h: { id: unknown }) => h.id === hook.id);
  assert.deepEqual(Object.keys(mine).sort(), [
    "channel",
    "createdAt",
    "id",
    "lastUsedAt",
    "name",
  ]);
  assert.equal(mine.lastUsedAt, null);
  assert.ok(
    !JSON.stringify(r.data).includes(secretOf(hook.url)!),
    "the list never carries the secret",
  );
  assert.ok(
    !JSON.stringify(r.data).includes("secret"),
    "no secret field of any kind",
  );

  r = await alice.del(`/hooks/${encodeURIComponent(hook.id)}`);
  assert.equal(r.status, 200);
  assert.ok(!JSON.stringify(r.data).includes(secretOf(hook.url)!));
  assert.equal(
    (await alice.del(`/hooks/${encodeURIComponent(hook.id)}`)).status,
    404,
    "revoked is gone",
  );
  assert.ok(
    !(await alice.get("/hooks")).data.hooks.some(
      (h: { id: unknown }) => h.id === hook.id,
    ),
  );
});

test("a hook is its maker's: made where they may post, listed and revoked by them alone", async () => {
  const { cid, hook } = await newHook("shared");
  // bob may post there too, so he may have a hook of his own there; alice's is not his
  let r = await bob.post("/hooks", { channel: cid, name: "mine" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(
    (await bob.del(`/hooks/${encodeURIComponent(hook.id)}`)).status,
    404,
    "someone else's hook is not there for him",
  );
  assert.deepEqual(
    (await bob.get("/hooks")).data.hooks.map((h: { name: unknown }) => h.name),
    ["mine"],
  );
  assert.ok(
    !(await alice.get("/hooks")).data.hooks.some(
      (h: { name: string }) => h.name === "mine",
    ),
  );
  // a channel closed to him is not his to hook
  assert.equal((await closeTo("alice", "secret-room/")).status, 200);
  r = await bob.post("/hooks", { channel: "secret-room/plans", name: "x" });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, "not_allowed");
  assert.equal(
    (await alice.post("/hooks", { channel: "secret-room/plans", name: "x" }))
      .status,
    201,
  );
  // what is not a channel, who is not a person, and nobody at all
  assert.equal(
    (await alice.post("/hooks", { channel: "Not A Channel", name: "x" })).data
      .error.code,
    "bad_channel",
  );
  assert.equal(
    (await as("alice.pod").post("/hooks", { channel: cid, name: "x" })).data
      .error.code,
    "person_only",
  );
  assert.equal(
    (await api("POST", "/hooks", { channel: cid, name: "x" })).status,
    401,
    "no identity at all",
  );
  // a workspace with no board of its name has nowhere to post
  assert.equal(
    (
      await client(srv.url, "noboard")("POST", "/hooks?as=alice", {
        channel: "x",
        name: "h",
      })
    ).status,
    404,
  );
  // the hook still works after the refusals
  assert.equal((await ingress(hook.url, { text: "still here" })).status, 201);
});

test("create validates the name", async () => {
  const cid = "names";
  for (const name of [
    "",
    "  ",
    "a.b",
    "bad:name",
    "x".repeat(61),
    5,
    undefined,
  ]) {
    const r = await alice.post("/hooks", { channel: cid, name });
    assert.equal(r.status, 400, JSON.stringify(name));
    assert.equal(r.data.error.code, "bad_name");
    assert.equal(typeof r.data.error.message, "string");
  }
});

test("ingress: a post lands in the channel as a profile of the hook's maker, labelled, mentioning nobody, and is in the board's feed", async () => {
  const { cid, hook } = await newHook("builds", "CI");
  const head = (await board("alice", "GET", "/events?last=1")).data.cursor;

  let r = await ingress(hook.url, {
    text: "Build 42 passed",
    title: "main",
    status: "succeeded",
    url: "https://ci.example.com/runs/42",
    source: "ci",
  });
  assert.equal(r.status, 201);
  const { id } = await r.text().then(JSON.parse);

  const m = (await messagesIn(cid)).find((x: { id: unknown }) => x.id === id);
  assert.ok(m, "visible in the channel");
  assert.equal(
    m.by.actor,
    "gateway:user:alice+hook-ci",
    "a profile's name is kept in lower case",
  );
  assert.equal(
    m.by.principal,
    "gateway:user:alice",
    "what a hook says is its maker's to answer for",
  );
  assert.equal(
    m.text,
    "main - succeeded - https://ci.example.com/runs/42\nBuild 42 passed",
  );
  assert.deepEqual(m.labels, {
    hook: hook.id.split("~")[1],
    status: "succeeded",
    source: "ci",
  });
  assert.equal(m.re, null);
  const fed = (
    await board("bob", "GET", `/events?after=${head}`)
  ).data.events.find(
    (e: { type: string; message: { id: unknown } }) =>
      e.type === "message.posted" && e.message.id === id,
  );
  assert.ok(fed, "everyone following the board hears of it");

  // a text-only post is just the text; a name in it mentions nobody; lastUsedAt moves
  r = await ingress(hook.url, { text: "plain <b>text</b> @alice" });
  assert.equal(r.status, 201);
  const last = (await messagesIn(cid, "bob")).at(-1);
  assert.equal(
    last.text,
    "plain <b>text</b> @\u200balice",
    "as plain text, the mention defused",
  );
  assert.equal(
    (await board("alice", "GET", "/threads?mentions=me&channel=builds")).data
      .threads.length,
    0,
    "an app's text mentions no one",
  );
  assert.ok(
    (await alice.get("/hooks")).data.hooks.find(
      (x: { id: unknown }) => x.id === hook.id,
    ).lastUsedAt > 0,
  );
});

test("ingress: wrong secret, unknown id, revoked hook, bad shapes and other methods are the same 404", async () => {
  const { hook } = await newHook("quiet", "q");
  const secret = secretOf(hook.url);
  const base = hook.url.slice(0, -secret!.length);
  const flipped = secret!.slice(0, -1) + (secret!.endsWith("0") ? "1" : "0"); // one bit of the MAC
  const otherRand = (secret![0] === "0" ? "1" : "0") + secret!.slice(1); // a valid MAC for another random part is not valid here
  const cases = [
    [base + flipped, "POST"],
    [base + otherRand, "POST"],
    [base + FORGED, "POST"],
    [base + "0".repeat(64), "POST"],
    [base + "short", "POST"],
    [`${srv.url}/hooks/hookws~h${"0".repeat(16)}/${secret}`, "POST"],
    [`${srv.url}/hooks/other~h${"0".repeat(16)}/${secret}`, "POST"],
    [`${srv.url}/hooks/nonsense/${secret}`, "POST"],
    [`${srv.url}/hooks/${hook.id}`, "POST"],
    [`${srv.url}/hooks/${hook.id}/${secret}/extra`, "POST"],
    [hook.url, "GET"],
    [hook.url, "PUT"],
  ];
  const seen = new Set<string>();
  for (const [url, method] of cases) {
    const r = await ingress(url, method === "GET" ? undefined : { text: "x" }, {
      method,
    });
    assert.equal(r.status, 404, `${method} ${url}`);
    seen.add(await r.text());
  }
  assert.equal(seen.size, 1, "one answer, whichever part was wrong");
  assert.ok(![...seen].some((s) => s.includes(hook.id) || s.includes(secret!)));

  assert.equal(
    (await alice.del(`/hooks/${encodeURIComponent(hook.id)}`)).status,
    200,
  );
  const r = await ingress(hook.url, { text: "after revoke" });
  assert.equal(r.status, 404);
  assert.equal(
    await r.text(),
    [...seen][0],
    "a revoked hook answers like an unknown one",
  );
});

test("a forged URL opens no object: a made-up workspace is never created, and a revoked hook with a right MAC is still 404", async () => {
  const listing = () =>
    readdirSync(srv.dataDir, { recursive: true, encoding: "utf8" })
      .map((f) => [
        f,
        statSync(path.join(srv.dataDir, f)).isDirectory()
          ? 0
          : statSync(path.join(srv.dataDir, f)).size,
      ])
      .sort();
  const { hook } = await newHook("forgery", "forge");
  await sleep(300);
  const before = listing();
  // valid shapes for workspaces that were never used, with MACs that are not ours
  for (const ws of ["ghostws", "ghost2", "hookws2"]) {
    for (const secret of [
      FORGED,
      "0".repeat(32) + "." + "0".repeat(64),
      secretOf(hook.url),
    ]) {
      const r = await ingress(
        `${srv.url}/hooks/${ws}~h${"1".repeat(16)}/${secret}`,
        { text: "x" },
      );
      assert.equal(r.status, 404, `${ws} ${secret}`);
    }
  }
  await sleep(300);
  assert.deepEqual(listing(), before, "no object was created or written");
  // the control: naming a workspace the ordinary way does create its object
  assert.equal((await fetch(`${srv.url}/w/ghostws?as=alice`)).status, 200);
  await sleep(300);
  assert.notDeepEqual(
    listing(),
    before,
    "the listing does notice an opened object",
  );

  // a right MAC is not enough once the hook is revoked (the stored hash is the second layer)
  const live = await newHook("forgery-live", "live");
  assert.equal((await ingress(live.hook.url, { text: "before" })).status, 201);
  assert.equal(
    (await alice.del(`/hooks/${encodeURIComponent(live.hook.id)}`)).status,
    200,
  );
  assert.equal((await ingress(live.hook.url, { text: "after" })).status, 404);
});

test("a gateway without a broker secret makes no hook", async () => {
  const bare = await testServer();
  try {
    const c = client(bare.url, "nokey");
    assert.equal(
      (await board("alice", "POST", "", { name: "nokey" }, "/b", bare)).status,
      201,
    );
    const r = await c("POST", "/hooks?as=alice", { channel: "x", name: "h" });
    assert.equal(r.status, 501);
    assert.equal(r.data.error.code, "no_key");
  } finally {
    await bare.stop();
    bare.cleanup();
  }
});

test("ingress: it stops once its maker may no longer post there, and is back when they may", async () => {
  const r = await bob.post("/hooks", { channel: "going/out", name: "g" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal((await ingress(r.data.url, { text: "one" })).status, 201);
  // alice, who manages the board, closes that part of it to everyone but herself
  const closed = await closeTo("alice", "going/");
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(
    (await ingress(r.data.url, { text: "two" })).status,
    404,
    "a hook is no way around the board's own rules",
  );
  // The lock first, then her own way in: the other order would shut her out, and the board refuses that.
  for (const g of [...closed.data.grants].reverse())
    assert.equal(
      (await board("alice", "POST", `/grants/${g.id}/revoke`, {})).status,
      200,
    );
  assert.equal(
    (await ingress(r.data.url, { text: "three" })).status,
    201,
    "back when he may",
  );
  assert.deepEqual(
    (await messagesIn("going/out")).map((m: { text: unknown }) => m.text),
    ["one", "three"],
  );
});

test("ingress: size and field limits are 400s with {error:{code,message}}", async () => {
  const { hook } = await newHook("limits", "lim");
  const bad = async (body: unknown, code: string, opts?: { raw: boolean }) => {
    const r = await ingress(hook.url, body, opts);
    const d = await r.text().then(JSON.parse);
    assert.equal(r.status, 400, `${code}: ${JSON.stringify(d)}`);
    assert.equal(d.error.code, code);
    assert.equal(typeof d.error.message, "string");
    assert.equal(d.code, code, "the gateway's flat fields stay beside it");
  };
  await bad("{nope", "bad_json", { raw: true });
  await bad([1], "bad_request");
  await bad("null", "bad_request", { raw: true });
  await bad({}, "bad_text");
  await bad({ text: "   " }, "bad_text");
  await bad({ text: 5 }, "bad_text");
  await bad({ text: "x".repeat(4001) }, "bad_text");
  await bad({ text: "ok", title: "t".repeat(201) }, "bad_title");
  await bad({ text: "ok", source: "s".repeat(61) }, "bad_source");
  await bad({ text: "ok", status: "done" }, "bad_status");
  await bad({ text: "ok", status: 1 }, "bad_status");
  await bad({ text: "ok", url: "http://example.com/x" }, "bad_url");
  await bad({ text: "ok", url: "javascript:alert(1)" }, "bad_url");
  await bad({ text: "ok", url: "https://user:pw@example.com/" }, "bad_url");
  await bad({ text: "ok", url: "not a url" }, "bad_url");
  await bad(
    { text: "ok", url: "https://example.com/" + "a".repeat(500) },
    "bad_url",
  );
  // the limits themselves are allowed
  let r = await ingress(hook.url, {
    text: "x".repeat(4000),
    title: "t".repeat(200),
    source: "s".repeat(60),
    status: "running",
    url: "https://e.co/" + "a".repeat(400),
  });
  assert.equal(r.status, 201);
  for (const status of ["running", "succeeded", "failed", "cancelled"])
    assert.equal((await ingress(hook.url, { text: "s", status })).status, 201);
  // control characters are dropped from stored text
  r = await ingress(hook.url, { text: "a\u0000b\u0007c\r\nd" });
  assert.equal(r.status, 201);
  assert.equal((await messagesIn("limits")).at(-1).text, "abc\nd");

  // 16 KB: over it is refused (413) before and whatever the headers claim
  r = await ingress(hook.url, JSON.stringify({ text: "x".repeat(17 * 1024) }), {
    raw: true,
  });
  assert.equal(r.status, 413);
  assert.equal((await r.text().then(JSON.parse)).error.code, "too_large");
  r = await ingress(
    hook.url,
    JSON.stringify({
      text: "é".repeat(3000),
      title: "é".repeat(200),
      pad: "p".repeat(16 * 1024),
    }),
    { raw: true },
  );
  assert.equal(r.status, 413, "counted in bytes");
});

test("ingress: each hook has its own rate limit, spent only by a post that had the right secret", async () => {
  const a = await newHook("rate-a", "a");
  const b = await newHook("rate-b", "b");
  // wrong secrets spend nothing
  const base = a.hook.url.slice(0, -secretOf(a.hook.url)!.length);
  for (let i = 0; i < 5; i++)
    assert.equal((await ingress(base + FORGED, { text: "x" })).status, 404);
  for (let i = 0; i < HOOK_RATE_MAX; i++)
    assert.equal(
      (await ingress(a.hook.url, { text: `n${i}` })).status,
      201,
      `post ${i}`,
    );
  const r = await ingress(a.hook.url, { text: "one too many" });
  assert.equal(r.status, 429);
  assert.equal((await r.text().then(JSON.parse)).error.code, "slow_down");
  assert.ok(Number(r.headers.get("retry-after")) >= 1);
  assert.equal(
    (await ingress(b.hook.url, { text: "another hook is not affected" }))
      .status,
    201,
  );
  // a refused post is not stored
  const msgs = await messagesIn(a.cid);
  assert.equal(
    msgs.filter((m: { labels: { hook: unknown } }) => m.labels.hook).length,
    HOOK_RATE_MAX,
  );
});

test("the secret is nowhere but the URL it was shown in: not in the logs, the data directory or any answer", async () => {
  const { hook } = await newHook("leaks", "leak");
  const secret = secretOf(hook.url);
  // the bad calls too: a wrong secret, a bad body, a good post
  await ingress(hook.url.slice(0, -secret!.length) + FORGED, { text: "x" });
  await ingress(hook.url, "{bad", { raw: true });
  await ingress(hook.url, { text: "good" });
  await alice.get("/hooks");
  await alice.get("/");
  await sleep(300);
  assert.ok(!srv.log.includes(secret!), "not in the server's output");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = path.join(dir, f);
      return statSync(p).isDirectory() ? files(p) : [p];
    });
  for (const f of files(srv.dataDir)) {
    assert.ok(
      !readFileSync(f).includes(secret!),
      `not stored in ${path.relative(srv.dataDir, f)}`,
    );
  }
  const state = await alice.get("/");
  assert.ok(!JSON.stringify(state.data).includes(secret!));
  const events = await api("GET", "/events?since=0&as=alice");
  assert.ok(!JSON.stringify(events.data).includes(secret!));
});

test("the help list names the hook routes", async () => {
  const help = await (await fetch(`${srv.url}/help`)).text().then(JSON.parse);
  assert.ok(
    help.routes.some((r: string) => /^POST\s+\/w\/:ws\/hooks /.test(r)),
  );
  assert.ok(
    help.routes.some(
      (r: string) =>
        /^GET\s+\/w\/:ws\/hooks /.test(r) &&
        r.includes("DELETE /w/:ws/hooks/:id"),
    ),
  );
  assert.ok(
    help.routes.some((r: string) => /^POST\s+\/hooks\/:id\/:secret /.test(r)),
  );
});

test("coordinator hook create | list | revoke", async () => {
  const root = tempDir("cb-hookcli-");
  const run = cliRunner({ url: srv.url, ws: "hookws" });
  assert.equal(run("alice", root, ["hook", "create"]).code, 2);
  assert.equal(run("alice", root, ["hook", "bogus"]).code, 2);
  let r = run("alice", root, ["hook", "create", "from-cli", "--name", "Cli"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.name, "Cli");
  assert.match(
    r.json.url,
    /\/hooks\/hookws~h[0-9a-f]{16}\/[0-9a-f]{32}\.[0-9a-f]{64}$/,
  );
  assert.equal(
    (await ingress(r.json.url, { text: "from the cli test" })).status,
    201,
  );
  const id = r.json.id;
  r = run("alice", root, ["hook", "list"]);
  assert.equal(r.code, 0, r.stderr);
  const row = r.jsonLines().find((h) => h.id === id);
  assert.equal(row.channel.length > 0, true);
  assert.ok(!r.stdout.includes("/hooks/"), "list prints no URL");
  r = run("bob", root, ["hook", "revoke", id]);
  assert.equal(r.code, 1, "not its maker");
  r = run("alice", root, ["hook", "revoke", id]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
});

// ---- the limits are decided in one statement (src/workspace/hooks.ts) -------------------------------

test("13.1 posts that arrive together cannot exceed a hook's limit", async () => {
  const { hook } = await newHook("burst", "burst");
  const answers = await Promise.all(
    Array.from({ length: HOOK_RATE_MAX + 20 }, (_, i) =>
      ingress(hook.url, { text: `b${i}` }),
    ),
  );
  const statuses = answers.map((r) => r.status);
  assert.equal(
    statuses.filter((s) => s === 201).length,
    HOOK_RATE_MAX,
    `exactly the limit is posted: ${[...new Set(statuses)]}`,
  );
  assert.equal(statuses.filter((s) => s === 429).length, 20);
  assert.equal(
    (await messagesIn("burst")).filter(
      (m: { labels: { hook: unknown } }) => m.labels.hook,
    ).length,
    HOOK_RATE_MAX,
  );
});

test("13.2 hooks made together cannot exceed a channel's limit (20)", async () => {
  const answers = await Promise.all(
    Array.from({ length: 28 }, (_, i) =>
      alice.post("/hooks", { channel: "crowded", name: `h${i}` }),
    ),
  );
  const made = answers.filter((r) => r.status === 201);
  assert.equal(
    made.length,
    20,
    `exactly 20 are made: ${answers.map((r) => r.status)}`,
  );
  assert.ok(
    answers
      .filter((r) => r.status !== 201)
      .every((r) => r.status === 409 && r.data.error.code === "too_many"),
  );
  assert.equal(
    (await alice.get("/hooks")).data.hooks.filter(
      (h: { channel: string }) => h.channel === "crowded",
    ).length,
    20,
  );
});

test("13.3 a post the board refuses does not spend the hook's budget", async () => {
  const r = await bob.post("/hooks", { channel: "spend/out", name: "s" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal((await ingress(r.data.url, { text: "one" })).status, 201);
  const closed = await closeTo("alice", "spend/");
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  // More refused posts than the whole budget: none of them was a post.
  for (let i = 0; i < HOOK_RATE_MAX + 5; i++)
    assert.equal((await ingress(r.data.url, { text: `no${i}` })).status, 404);
  for (const g of [...closed.data.grants].reverse())
    assert.equal(
      (await board("alice", "POST", `/grants/${g.id}/revoke`, {})).status,
      200,
    );
  assert.equal(
    (await ingress(r.data.url, { text: "again" })).status,
    201,
    "the budget is what it was: refused posts cost nothing",
  );
  assert.deepEqual(
    (await messagesIn("spend/out")).map((m: { text: unknown }) => m.text),
    ["one", "again"],
  );
});
