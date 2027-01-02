// One channel shared between two companies' HQs (src/shares/): the link, who sees what on either side, tickets, and the
// end of it. Two real gateways (test/two-hqs-kit.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { call, codeOf, tokenOf, type TwoHqs, twoHqs } from "./two-hqs-kit.ts";

const TEAM = "beta-org/platform";
let hqs: TwoHqs;
/** Acme: octo made the board and manages it, hubot is a colleague. Beta: alice manages and is in the team, bob is not. */
let octo: string;
let hubot: string;
let agent: string;
let alice: string;
let bob: string;
let alicesAgent: string;

const acme = (token: string, method: string, path: string, body?: unknown) =>
  call(hqs.alphaUrl, token, method, path, body);
const beta = (token: string, method: string, path: string, body?: unknown) =>
  call(hqs.betaUrl, token, method, path, body);
const post = (channel: string, text: string) => ({ channel, text });

/** Shares a channel of acme's and has alice accept it: the name beta's board gets, and the share's id. */
async function shared(
  channel: string,
  { write = true, team = null as string | null } = {},
) {
  const made = await acme(octo, "POST", "/b/company/x/shares", {
    channel,
    partner: "Beta",
    write,
  });
  assert.equal(made.status, 201, made.text);
  const taken = await beta(alice, "POST", "/b", {
    link: made.data.link,
    team,
  });
  assert.equal(taken.status, 201, taken.text);
  return {
    board: String(taken.data.board.name),
    id: String(made.data.share.id),
    link: String(made.data.link),
  };
}

before(async () => {
  hqs = await twoHqs();
  octo = await tokenOf(hqs.alphaUrl, "octo");
  hubot = await tokenOf(hqs.alphaUrl, "hubot");
  agent = await tokenOf(hqs.alphaUrl, "octo", "claude");
  alice = await tokenOf(hqs.betaUrl, "alice");
  bob = await tokenOf(hqs.betaUrl, "bob");
  alicesAgent = await tokenOf(hqs.betaUrl, "alice", "claude");
  await acme(octo, "POST", "/b", { name: "company" });
  await acme(octo, "POST", "/b/company/messages", post("dev", "our secret"));
});
after(() => hqs.stop());

test("a link opens one channel: the other HQ lists it, its people read and write there as themselves, and see nothing else", async () => {
  await acme(
    octo,
    "POST",
    "/b/company/messages",
    post("support", "hello Beta"),
  );
  const { board, link } = await shared("support");
  assert.equal(board, "acme-support");
  const listed = (await beta(bob, "GET", "/b")).data.boards.find(
    (b: { name: string }) => b.name === board,
  );
  assert.deepEqual(listed.from, {
    hq: "acme",
    channel: "support",
    write: true,
  });
  assert.doesNotMatch(JSON.stringify(listed), /hqs_/);

  const read = await beta(bob, "GET", `/b/${board}/messages?channel=support`);
  assert.deepEqual(
    read.data.messages.map((m: { text: string }) => m.text),
    ["hello Beta"],
  );
  const wrote = await beta(
    bob,
    "POST",
    `/b/${board}/messages`,
    post("support", "hi Acme"),
  );
  assert.equal(wrote.status, 201, wrote.text);
  const seen = await acme(
    hubot,
    "GET",
    "/b/company/messages?channel=support&limit=5",
  );
  assert.match(seen.text, /gateway:peer:beta:bob/);
  assert.match(seen.text, /hi Acme/);
  const called = await acme(
    octo,
    "POST",
    "/b/company/messages",
    post("support", "@bob--beta thank you"),
  );
  assert.equal(called.data.mentions[0].actor.id, "gateway:peer:beta:bob");

  const channels = await beta(alice, "GET", `/b/${board}/channels`);
  assert.deepEqual(
    channels.data.channels.map((c: { path: string }) => c.path),
    ["support"],
  );
  for (const path of ["messages?channel=dev", "threads", "events?last=50"])
    assert.doesNotMatch(
      (await beta(alice, "GET", `/b/${board}/${path}`)).text,
      /our secret/,
      path,
    );
  const elsewhere = await beta(
    alice,
    "POST",
    `/b/${board}/messages`,
    post("dev", "x"),
  );
  assert.equal(elsewhere.status, 403);

  // The link is spent, and the owner's people see who it is shared with.
  const again = await beta(alice, "POST", "/b", { link });
  assert.equal(codeOf(again), "link_used");
  const shares = (await acme(hubot, "GET", "/b/company/x/shares")).data.shares;
  assert.equal(shares[0].partner, "Beta");
  assert.equal(shares[0].state, "accepted");
  const second = await acme(octo, "POST", "/b/company/x/shares", {
    channel: "support",
    partner: "Gamma",
    write: false,
  });
  assert.equal(codeOf(second), "already_shared");
});

test("a ticket: a task of theirs is taken and finished here, and they see both", async () => {
  const { board } = await shared("tickets");
  const made = await beta(alice, "POST", `/b/${board}/tasks`, {
    channel: "tickets",
    text: "Login is broken",
  });
  assert.equal(made.status, 201, made.text);
  const { id } = made.data.task;
  const claimed = await acme(octo, "POST", `/b/company/tasks/${id}/claim`, {
    lease: 600,
  });
  assert.equal(claimed.status, 200, claimed.text);
  assert.match(
    (await beta(alice, "GET", `/b/${board}/tasks`)).text,
    /gateway:user:octo/,
  );
  const finished = await acme(octo, "POST", `/b/company/tasks/${id}/complete`, {
    epoch: claimed.data.claim.epoch,
    token: claimed.data.claim.token,
  });
  assert.equal(finished.status, 200, finished.text);
  const after = await beta(alice, "GET", `/b/${board}/messages/${id}`);
  assert.match(after.text, /done|completed/);
});

test("read only: they read it and write nothing", async () => {
  await acme(octo, "POST", "/b/company/messages", post("news", "we moved"));
  const { board } = await shared("news", { write: false });
  assert.match(
    (await beta(bob, "GET", `/b/${board}/messages?channel=news`)).text,
    /we moved/,
  );
  const wrote = await beta(
    bob,
    "POST",
    `/b/${board}/messages`,
    post("news", "x"),
  );
  assert.equal(wrote.status, 403, wrote.text);
});

test("agents read a shared channel and write nothing in it, on either side; the rest of the board stays theirs", async () => {
  const { board } = await shared("ops");
  const ours = (channel: string) =>
    acme(agent, "POST", "/b/company/messages", post(channel, "from an agent"));
  assert.equal((await ours("ops")).status, 403);
  assert.equal((await ours("dev")).status, 201);
  const theirs = await beta(
    alicesAgent,
    "POST",
    `/b/${board}/messages`,
    post("ops", "x"),
  );
  assert.equal(codeOf(theirs), "person_only");
  assert.equal(
    (await beta(alicesAgent, "GET", `/b/${board}/messages?channel=ops`)).status,
    200,
  );
});

test("for one GitHub team there: nobody else lists it or reads it", async () => {
  const { board } = await shared("partners", { team: TEAM });
  const names = async (token: string) =>
    (await beta(token, "GET", "/b")).data.boards.map(
      (b: { name: string }) => b.name,
    );
  assert.ok((await names(alice)).includes(board));
  assert.ok(!(await names(bob)).includes(board));
  assert.equal(
    (await beta(bob, "GET", `/b/${board}/messages?channel=partners`)).status,
    403,
  );
});

test("who may share, stop and accept", async () => {
  const ask = (token: string, body: object) =>
    acme(token, "POST", "/b/company/x/shares", {
      channel: "plans",
      partner: "Beta",
      write: true,
      ...body,
    });
  assert.equal(codeOf(await ask(hubot, {})), "not_allowed");
  assert.equal(codeOf(await ask(agent, {})), "person_only");
  assert.equal(codeOf(await ask(octo, { partner: " " })), "invalid_partner");
  assert.equal(
    codeOf(await ask(octo, { channel: "agents/octo/claude" })),
    "invalid_channel",
  );
  const made = await ask(octo, {});
  const { link, share } = made.data;
  assert.equal(codeOf(await beta(bob, "POST", "/b", { link })), "not_allowed");
  assert.equal(
    codeOf(await beta(alicesAgent, "POST", "/b", { link })),
    "person_only",
  );
  for (const bad of [
    link.replace(/#.*/, ""),
    link.replace("/share", "/x"),
    "https://api.example.test/share#hqs_short",
  ])
    assert.equal(
      codeOf(await beta(alice, "POST", "/b", { link: bad })),
      "invalid_link",
      bad,
    );
  assert.equal(
    (await acme(hubot, "DELETE", `/b/company/x/shares/${share.id}`)).status,
    403,
  );
  // Stopped before anybody used it: the link is worth nothing.
  assert.equal(
    (await acme(octo, "DELETE", `/b/company/x/shares/${share.id}`)).status,
    204,
  );
  assert.equal(codeOf(await beta(alice, "POST", "/b", { link })), "link_used");
});

test("a private channel is not shared, and one that is read only is shared to read only", async () => {
  const keep = (channel: string, everyone: string[]) =>
    acme(octo, "POST", "/b/company/grants/batch", {
      grants: [
        {
          principals: [{ kind: "user", userId: "octo" }],
          can: { [`${channel}/`]: "all" },
        },
        {
          principals: [{ kind: "everyone" }],
          can: { [`${channel}/`]: everyone },
        },
      ],
    });
  await keep("board-room", []);
  await keep("announcements", ["read", "react"]);
  const ask = (channel: string, write: boolean) =>
    acme(octo, "POST", "/b/company/x/shares", {
      channel,
      partner: "Beta",
      write,
    });
  assert.equal(codeOf(await ask("board-room", false)), "private_channel");
  assert.equal(codeOf(await ask("announcements", true)), "read_only_channel");
  assert.equal((await ask("announcements", false)).status, 201);
});

test("Stop ends it at once: the open feed closes, nothing is left to read there, and the address is not a way in", async () => {
  const { board, id } = await shared("trial");
  const feed = await fetch(`${hqs.betaUrl}/b/${board}/events?channel=trial`, {
    headers: {
      authorization: `Bearer ${alice}`,
      accept: "text/event-stream",
    },
  });
  assert.equal(feed.status, 200);
  const all = feed.text();
  await acme(octo, "POST", "/b/company/messages", post("trial", "before"));
  await new Promise((r) => setTimeout(r, 300));
  await acme(octo, "DELETE", `/b/company/x/shares/${id}`);
  await acme(octo, "POST", "/b/company/messages", post("trial", "after"));
  const heard = await all;
  assert.match(heard, /before/);
  assert.doesNotMatch(heard, /after/);
  const read = await beta(alice, "GET", `/b/${board}/messages?channel=trial`);
  assert.equal(read.status, 404);
  assert.equal(codeOf(read), "share_ended");
  const left = (await beta(alice, "GET", "/b")).data.boards;
  assert.ok(!left.some((b: { name: string }) => b.name === board));
  for (const key of [null, "hqs_x", octo])
    assert.notEqual(
      (
        await call(
          hqs.alphaUrl,
          key,
          "GET",
          "/shares/v1/b/messages?channel=trial",
          undefined,
          { "x-share-login": "octo" },
        )
      ).status,
      200,
    );
});

test("the other HQ gives it back: it leaves the list there, and is not shared here any more", async () => {
  const { board, id } = await shared("short-lived");
  assert.equal(
    codeOf(await beta(bob, "DELETE", `/b/${board}/x/remote`)),
    "not_maker",
  );
  assert.equal(
    (await beta(alice, "DELETE", `/b/${board}/x/remote`)).status,
    204,
  );
  assert.equal((await beta(alice, "GET", `/b/${board}/messages`)).status, 404);
  const shares = (await acme(octo, "GET", "/b/company/x/shares")).data.shares;
  assert.ok(!shares.some((s: { id: string }) => s.id === id));
});

test("another HQ reaches the protocol of the one channel: no grants, schedules, watchers or settings", async () => {
  const { board } = await shared("edges");
  for (const [method, path] of [
    ["POST", "/grants"],
    ["POST", "/schedules"],
    ["POST", "/watchers"],
    ["POST", "/syncs"],
    ["POST", "/channels"],
  ] as const)
    assert.equal(
      codeOf(await beta(alice, method, `/b/${board}${path}`, {})),
      "not_shared",
      path,
    );
  assert.equal(
    (await beta(alice, "GET", `/b/${board}/x/automations`)).status,
    404,
  );
  const spoofed = await call(
    hqs.betaUrl,
    bob,
    "GET",
    `/b/${board}/me`,
    undefined,
    { "x-share-login": "alice", "x-board-can": "*=all" },
  );
  assert.match(spoofed.text, /gateway:peer:beta:bob/);
  assert.doesNotMatch(spoofed.text, /manage/);
});
