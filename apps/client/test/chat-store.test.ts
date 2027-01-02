import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import type { Message } from "../src/api/answers.ts";
import type { Action, ChatState } from "../src/chat/chat-store.ts";
import { progressOf, recentOf, titleOfThread } from "../src/home/recent.ts";
import type { BoardEvent, WorkspaceAgent } from "../src/api/answers.ts";

/** A value the test expects to be there. */
const nth = <T>(list: readonly T[], i: number): T =>
  must(list[i < 0 ? list.length + i : i], `item ${i}`);
function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`no ${what}`);
  return value;
}

const T0 = Date.parse("2026-11-25T10:00:00.000Z");
let n = 0;
// A message as the board answers it. `by` is a workspace-style id: `ada`, `ada.pod`.
/** A message known only by its id and version: enough for `merge`. */
const stub = (id: string, version: number): Message => ({
  id,
  version,
  channel: "team",
  text: "",
  createdAt: new Date(T0).toISOString(),
});
function msg(
  id: string | number,
  by: string,
  over: Partial<Message> = {},
): Message {
  n += 1;
  const handle = S.handleOf(by);
  const actor = S.actorOf(by);
  return Object.assign(
    {
      id: String(id),
      channel: "team",
      text: `text ${id}`,
      re: null,
      replyTo: null,
      labels: {},
      reactions: {},
      by: {
        actor,
        principal: S.principalOf(S.ownerOf(by)),
        profile: S.isAgent(by) ? handle.split("/")[1] : null,
      },
      author: {
        kind: S.isAgent(by) ? "agent" : "person",
        handle,
        name: handle.split("/").at(-1),
      },
      attachments: [],
      createdAt: new Date(T0 + n * 1000).toISOString(),
      editedAt: null,
      deleted: false,
      version: Number(id),
    },
    over,
  );
}
const posted = (m: Message): Action => ({
  type: "event",
  event: { type: "message.posted", cursor: m.id, message: m },
});
const changed = (m: Message, type = "message.edited"): Action => ({
  type: "event",
  event: { type, cursor: String(m.version), message: m },
});

// The agents the workspace lists: ada's and bob's pods, both online.
const POD_AGENTS: WorkspaceAgent[] = [
  { id: "ada.pod", online: true, info: {}, last_seen: T0 },
  { id: "bob.pod", online: true, info: {}, last_seen: T0 },
];
function start(login = "ada") {
  let s = S.reduce(S.initial(null), { type: "me", me: S.meOf(login) });
  s = S.reduce(s, { type: "board", name: "e2e" });
  return S.reduce(s, { type: "agents", list: POD_AGENTS });
}
// "A minute after the messages were written": the cards read the clock (a silent agent, an old question).
const NOW = T0 + 60 * 1000;
const runOf = (s: ChatState, m: Message | undefined, now = NOW) =>
  S.runOf(s, must(m, "run"), now);
const askOf = (s: ChatState, m: Message | undefined, now = NOW) =>
  S.askOf(s, must(m, "ask"), now);
const run = (s: ChatState, ...actions: Action[]): ChatState =>
  actions.reduce(S.reduce, s);

test("who is who: a person, and an agent by its workspace id or its board handle", () => {
  assert.equal(S.ownerOf("ada.pod"), "ada");
  assert.equal(S.ownerOf("ada/pod"), "ada");
  assert.equal(S.isAgent("ada"), false);
  assert.equal(S.isAgent("ada/pod"), true);
  assert.equal(S.handleOf("Ada.pod"), "ada/pod");
  // The gateway's own rule for a label that is not a profile name.
  assert.equal(S.handleOf("ada.code_review"), "ada/code-review");
  assert.equal(S.handleOf("ada.2nd"), "ada/a2nd");
  assert.equal(S.actorOf("ada.pod"), "gateway:user:ada+pod");
  assert.equal(S.actorOf("Ada"), "gateway:user:ada");
  assert.equal(S.handleOfActor("gateway:user:ada+pod"), "ada/pod");
  assert.equal(S.handleOfActor("slack:user:U1"), "slack:user:U1");
  assert.equal(S.agentChannel("ada.pod"), "agents/ada/pod");
  assert.equal(S.channelAgent("agents/ada/pod"), "ada/pod");
  assert.equal(S.channelAgent("agents/ada"), null);
  assert.equal(S.boardOfWorkspace("E2E"), "e2e");
  assert.equal(S.boardOfWorkspace("not a board"), null);
  assert.deepEqual(S.meOf("Ada"), {
    login: "Ada",
    principal: "gateway:user:ada",
    actor: "gateway:user:ada",
    handle: "ada",
    can: null,
  });
  assert.equal(S.meOf(null), null);
});

test("boards: the list sorted, one added, and another board starts from nothing", () => {
  let s = start();
  s = run(
    s,
    { type: "boards", list: [{ name: "ops" }, { name: "e2e" }] },
    { type: "boardAdded", board: { name: "lab" } },
  );
  assert.deepEqual(
    must(s.boards).map((b) => b.name),
    ["e2e", "lab", "ops"],
  );
  s = run(
    s,
    { type: "channels", list: [{ path: "team", messages: 2 }] },
    posted(msg(1, "bob")),
  );
  assert.equal(Object.keys(s.messages).length, 1);
  assert.equal(
    S.reduce(s, { type: "board", name: "e2e" }),
    s,
    "the same board changes nothing",
  );
  const other = S.reduce(s, { type: "board", name: "ops" });
  assert.deepEqual(
    [
      other.board,
      Object.keys(other.messages).length,
      Object.keys(other.channels).length,
      must(other.boards).length,
    ],
    ["ops", 0, 0, 3],
  );
  assert.equal(must(other.me).login, "ada");
});

test("views merge by id and the higher version wins, whatever order they arrive in", () => {
  let s = start();
  const v1 = msg(5, "bob", { text: "first", version: 5 });
  const v2 = Object.assign({}, v1, {
    text: "edited",
    version: 9,
    editedAt: "x",
  });
  s = run(s, posted(v1), changed(v2));
  assert.equal(must(s.messages["5"]).text, "edited");
  // The older view, late (a page read before the edit, landing after it): nothing changes.
  const again = S.reduce(s, { type: "page", messages: [v1] });
  assert.equal(must(again.messages["5"]).text, "edited");
  assert.equal(
    S.reduce(s, posted(v1)),
    s,
    "an older event is not even a new state",
  );
  // The same event twice is the same message once.
  s = run(s, changed(v2), changed(v2));
  assert.equal(Object.keys(s.messages).length, 1);
  const { messages, fresh } = S.merge({ a: stub("a", 3) }, [
    stub("a", 2),
    stub("b", 1),
  ]);
  assert.deepEqual([must(messages.a).version, fresh], [3, ["b"]]);
});

test("a channel: its threads by latest activity, each with its reply count and newest reply", () => {
  let s = start();
  const a = msg(1, "ada", { text: "older thread" });
  const b = msg(2, "bob", { text: "newer thread" });
  const a1 = msg(3, "bob", { re: "1", text: "a reply" });
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [
      { message: a, replies: 4, last: a1 },
      { message: b, replies: 0, last: null },
    ],
    next: "790.771",
  });
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => [
      t.root.id,
      t.replies,
      t.last && must(t.last).id,
    ]),
    [
      ["2", 0, null],
      ["1", 4, "3"],
    ],
    "the thread replied to last is at the bottom",
  );
  assert.deepEqual(
    [must(s.lists.team).older, must(s.lists.team).loaded],
    ["790.771", true],
  );
  // An older page adds above, and says whether there is more behind it.
  const z = msg(0.5, "cy", {
    id: "z",
    text: "ancient",
    createdAt: new Date(T0 - 5000).toISOString(),
  });
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    older: true,
    threads: [{ message: z, replies: 0, last: null }],
    next: null,
  });
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => t.root.id),
    ["z", "2", "1"],
  );
  assert.equal(must(s.lists.team).older, null);
  // Read again after a reconnect: nothing is listed twice, and the page that reached furthest back still decides `older`.
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: a, replies: 4, last: a1 }],
    next: "1.1",
  });
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => t.root.id),
    ["z", "2", "1"],
  );
  assert.equal(must(s.lists.team).older, null);
  assert.deepEqual(S.threadsOf(s, "elsewhere"), []);
});

test("live: a new thread is listed, a reply is counted once and moves its thread down, a deleted reply is taken off", () => {
  let s = start();
  const a = msg(1, "ada");
  const b = msg(2, "bob");
  s = run(
    s,
    { type: "channels", list: [{ path: "team", messages: 2, threads: 2 }] },
    {
      type: "threads",
      channel: "team",
      threads: [
        { message: a, replies: 0, last: null },
        { message: b, replies: 0, last: null },
      ],
      next: null,
    },
  );
  const r = msg(3, "bob", { re: "1" });
  s = run(s, posted(r), posted(r));
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => [t.root.id, t.replies]),
    [
      ["2", 0],
      ["1", 1],
    ],
  );
  assert.equal(must(s.channels.team).messages, 3, "the channel counts it once");
  const c = msg(4, "cy", { text: "a third thread" });
  s = S.reduce(s, posted(c));
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => t.root.id),
    ["2", "1", "4"],
  );
  // An edit is not activity: nothing is counted and nothing moves.
  s = S.reduce(
    s,
    changed(Object.assign({}, r, { text: "reworded", version: 9 })),
  );
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => [t.root.id, t.replies]),
    [
      ["2", 0],
      ["1", 1],
      ["4", 0],
    ],
  );
  assert.equal(must(s.channels.team).messages, 4);
  // Deleted: off the count, and no longer its thread's newest.
  s = S.reduce(
    s,
    changed(
      Object.assign({}, r, { text: "", deleted: true, version: 12 }),
      "message.deleted",
    ),
  );
  const t1 = S.threadsOf(s, "team").find((t) => t.root.id === "1");
  assert.deepEqual([must(t1).replies, must(t1).last], [0, null]);
  // A deleted root with nothing under it is gone from the list; with replies it stays, as a tombstone.
  s = S.reduce(
    s,
    changed(
      Object.assign({}, c, { text: "", deleted: true, version: 13 }),
      "message.deleted",
    ),
  );
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => t.root.id),
    ["2", "1"],
  );
});

test("a reply in a thread this browser has not got marks it stale, and its summary read alone fills it in", () => {
  let s = start();
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [],
    next: null,
  });
  const r = msg(8, "bob", { re: "5" });
  s = S.reduce(s, posted(r));
  assert.deepEqual(Object.keys(s.stale), ["5"]);
  assert.deepEqual(S.threadsOf(s, "team"), []);
  const root = msg(5, "cy");
  s = S.reduce(s, {
    type: "summaries",
    threads: [{ message: root, replies: 2, last: r }],
    asked: ["5"],
  });
  assert.deepEqual(s.stale, {});
  assert.deepEqual(
    S.threadsOf(s, "team").map((t) => [t.root.id, t.replies, must(t.last).id]),
    [["5", 2, "8"]],
  );
  // A reply deleted that was never seen here: whether it was counted cannot be told, so it is read again.
  s = S.reduce(
    s,
    changed(
      msg(7, "bob", { re: "5", deleted: true, text: "", version: 20 }),
      "message.deleted",
    ),
  );
  assert.deepEqual(Object.keys(s.stale), ["5"]);
  // A thread that is gone is not asked for again.
  s = run(s, posted(msg(31, "bob", { re: "30" })), {
    type: "summaries",
    threads: [],
    asked: ["30", "5"],
  });
  assert.deepEqual(s.stale, {});
});

test("a thread read in full: its rows oldest first, and its own count from then on", () => {
  let s = start();
  const root = msg(1, "ada");
  const r1 = msg(2, "bob", { re: "1" });
  const r2 = msg(3, "cy", { re: "1" });
  const gone = msg(4, "cy", { re: "1", deleted: true, text: "" });
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: root, replies: 9, last: r2 }],
    next: null,
  });
  assert.equal(
    S.replyCount(s, "1"),
    9,
    "the board's count until the thread is read",
  );
  s = S.reduce(s, { type: "thread", message: root, replies: [r2, gone, r1] });
  assert.deepEqual(
    S.thread(s, "1").map((m) => m.id),
    ["1", "2", "3", "4"],
  );
  assert.equal(S.replyCount(s, "1"), 2, "deleted replies do not count");
  s = S.reduce(s, posted(msg(5, "bob", { re: "1" })));
  assert.equal(S.replyCount(s, "1"), 3);
  assert.equal(nth(S.thread(s, "1"), -1).id, "5");
  // The board's summary, read again later, does not override a thread that knows itself.
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: root, replies: 9, last: r2 }],
    next: null,
  });
  assert.equal(S.replyCount(s, "1"), 3);
});

test("sending: shown at once, replaced by the message whichever of the answer and the feed comes first, kept when it fails", () => {
  let s = start();
  s = run(
    s,
    { type: "channels", list: [{ path: "team", messages: 0 }] },
    { type: "threads", channel: "team", threads: [], next: null },
  );
  s = S.reduce(s, {
    type: "sending",
    key: "k1",
    channel: "team",
    re: null,
    text: "hi @bob",
    now: T0,
  });
  assert.deepEqual(
    S.pendingIn(s, "team").map((p) => [p.key, p.text, p.failed]),
    [["k1", "hi @bob", null]],
  );
  assert.deepEqual(S.pendingIn(s, "team", "7"), []);
  // The feed brings it first, its mention rewritten by the board: the pending one gives way.
  const landed = msg(10, "ada", { text: "hi @[gateway:user:bob]" });
  s = S.reduce(s, posted(landed));
  assert.deepEqual(S.pendingIn(s, "team"), []);
  s = S.reduce(s, { type: "sent", key: "k1", message: landed });
  assert.deepEqual(
    [S.threadsOf(s, "team").length, must(s.channels.team).messages],
    [1, 1],
    "once, and counted once",
  );
  // The answer first, then the feed.
  s = S.reduce(s, {
    type: "sending",
    key: "k2",
    channel: "team",
    re: "10",
    text: "a reply",
    now: T0,
  });
  assert.equal(S.pendingIn(s, "team", "10").length, 1);
  const reply = msg(11, "ada", { re: "10", text: "a reply" });
  s = run(s, { type: "sent", key: "k2", message: reply }, posted(reply));
  assert.deepEqual(
    [
      S.pendingIn(s, "team", "10").length,
      S.replyCount(s, "10"),
      must(s.channels.team).messages,
    ],
    [0, 1, 2],
  );
  // Someone else saying the same thing is not my post landing.
  s = S.reduce(s, {
    type: "sending",
    key: "k3",
    channel: "team",
    re: null,
    text: "same words",
    now: T0,
  });
  s = S.reduce(s, posted(msg(12, "bob", { text: "same words" })));
  assert.equal(S.pendingIn(s, "team").length, 1);
  s = S.reduce(s, { type: "sendRefused", key: "k3", error: "offline" });
  assert.equal(nth(S.pendingIn(s, "team"), 0).failed, "offline");
  s = S.reduce(s, { type: "discard", key: "k3" });
  assert.deepEqual(s.pending, []);
});

// ---- the outbox: a pending send is a lifecycle with a stable key ----------------------

const withKey = (
  id: string | number,
  by: string,
  over: Partial<Message> = {},
) => msg(id, by, Object.assign({ id: `app-${id}` }, over));
function sending(
  key = "app-1",
  over: Partial<Extract<Action, { type: "sending" }>> = {},
): ChatState {
  let s = start();
  s = run(
    s,
    { type: "channels", list: [{ path: "team", messages: 0 }] },
    { type: "threads", channel: "team", threads: [], next: null },
  );
  return S.reduce(s, {
    type: "sending",
    key,
    board: "e2e",
    channel: "team",
    re: null,
    text: "hi @bob",
    now: T0,
    ...over,
  });
}
const stateOf = (s: ChatState, key: string) =>
  s.pending.find((p) => p.key === key)?.state;

test("outbox: a response that never came leaves the post UNKNOWN, not failed, and the board's copy (found by its key) takes its place", () => {
  let s = sending();
  assert.equal(stateOf(s, "app-1"), "sending");
  s = S.reduce(s, { type: "sendLost", key: "app-1", board: "e2e" });
  assert.deepEqual(
    S.pendingIn(s, "team").map((p) => [p.state, p.failed]),
    [["unknown", null]],
  );
  // The feed brings it, its mention rewritten by the board: matched by the KEY, so the words do not matter.
  s = S.reduce(
    s,
    posted(
      withKey(1, "ada", {
        text: "hi @[gateway:user:bob], and more words the board added",
      }),
    ),
  );
  assert.deepEqual(S.pendingIn(s, "team"), []);
});

test("outbox: a refused post stays with its reason, and the real message arriving later still clears the red bubble", () => {
  let s = sending();
  s = S.reduce(s, {
    type: "sendRefused",
    key: "app-1",
    board: "e2e",
    error: "That did not look right.",
  });
  assert.deepEqual(
    S.pendingIn(s, "team").map((p) => [p.state, p.failed]),
    [["failed", "That did not look right."]],
  );
  // It landed after all (a refusal from a proxy in front, say): the board's copy is the truth.
  s = S.reduce(
    s,
    posted(withKey(1, "ada", { text: "something else entirely" })),
  );
  assert.deepEqual(
    S.pendingIn(s, "team"),
    [],
    'no red "Not sent" bubble beside the real message',
  );
});

test("outbox: a retry is the SAME key, keeps its place in time, and only an UNKNOWN or FAILED post can be retried", () => {
  let s = sending();
  const first = nth(s.pending, 0);
  const again = (st: ChatState) =>
    S.reduce(st, {
      type: "sending",
      key: "app-1",
      board: "e2e",
      channel: "team",
      re: null,
      text: "hi @bob",
      now: T0 + 60000,
    });
  assert.equal(
    again(s),
    s,
    "a second tap while it is in flight changes nothing",
  );
  s = S.reduce(s, { type: "sendLost", key: "app-1", board: "e2e" });
  s = again(s);
  assert.deepEqual(
    s.pending.map((p) => [p.key, p.state, p.createdAt, p.tries]),
    [["app-1", "sending", first.createdAt, 1]],
  );
  s = S.reduce(s, {
    type: "sendRefused",
    key: "app-1",
    board: "e2e",
    error: "no",
  });
  s = again(s);
  assert.deepEqual(
    s.pending.map((p) => [p.key, p.state, p.tries]),
    [["app-1", "sending", 2]],
  );
});

test("outbox: Discard cannot take back a request that is in flight; it removes an UNKNOWN or FAILED one", () => {
  let s = sending();
  assert.equal(S.reduce(s, { type: "discard", key: "app-1" }), s);
  s = S.reduce(s, { type: "sendLost", key: "app-1", board: "e2e" });
  assert.deepEqual(S.reduce(s, { type: "discard", key: "app-1" }).pending, []);
});

test("outbox: an answer that comes late, for a post the person discarded, still shows the message that landed", () => {
  let s = sending();
  s = run(
    s,
    { type: "sendLost", key: "app-1", board: "e2e" },
    { type: "discard", key: "app-1" },
  );
  s = S.reduce(s, {
    type: "sent",
    key: "app-1",
    board: "e2e",
    message: withKey(1, "ada"),
  });
  assert.deepEqual([s.pending.length, S.threadsOf(s, "team").length], [0, 1]);
});

test("outbox: an answer or a failure that belongs to another board is dropped, never applied to this one", () => {
  const s = sending();
  const same = s;
  assert.equal(
    S.reduce(s, {
      type: "sent",
      key: "app-1",
      board: "ops",
      message: withKey(1, "ada"),
    }),
    same,
  );
  assert.equal(
    S.reduce(s, { type: "sendLost", key: "app-1", board: "ops" }),
    same,
  );
  assert.equal(
    S.reduce(s, {
      type: "sendRefused",
      key: "app-1",
      board: "ops",
      error: "x",
    }),
    same,
  );
  assert.equal(
    S.reduce(s, {
      type: "sending",
      key: "app-9",
      board: "ops",
      channel: "team",
      text: "x",
      now: T0,
    }),
    same,
  );
});

test("outbox: a board switch clears what is on screen; the posts that were pending come back through `outbox`, as UNKNOWN when they were in flight", () => {
  let s = sending("app-1");
  s = run(
    s,
    {
      type: "sending",
      key: "app-2",
      board: "e2e",
      channel: "team",
      re: "5",
      text: "two",
      now: T0 + 1,
    },
    { type: "sendRefused", key: "app-2", board: "e2e", error: "No." },
  );
  const saved = s.pending;
  s = S.reduce(s, { type: "board", name: "ops" });
  assert.deepEqual(s.pending, []);
  // Not this board's: dropped.
  assert.deepEqual(
    S.reduce(s, { type: "outbox", board: "e2e", items: saved }).pending,
    [],
  );
  s = S.reduce(s, { type: "board", name: "e2e" });
  s = S.reduce(s, { type: "outbox", board: "e2e", items: saved });
  assert.deepEqual(
    s.pending.map((p) => [p.key, p.state, p.text, p.re]),
    [
      ["app-1", "unknown", "hi @bob", null],
      ["app-2", "failed", "two", "5"],
    ],
  );
  // Restoring twice does not double them, and what the feed already brought is not restored.
  assert.equal(
    S.reduce(s, { type: "outbox", board: "e2e", items: saved }).pending.length,
    2,
  );
  s = S.reduce(s, posted(withKey(1, "ada")));
  assert.deepEqual(
    s.pending.map((p) => p.key),
    ["app-2"],
  );
});

test("outbox: items read back from storage are checked, not trusted", () => {
  let s = start();
  s = S.reduce(s, {
    type: "outbox",
    board: "e2e",
    items: [
      { key: "a", channel: "team", text: "ok", state: "weird", createdAt: "x" },
      null,
      { channel: "team" },
      { key: 5 },
      { key: "b", text: "no channel" },
    ],
  });
  assert.deepEqual(
    s.pending.map((p) => [p.key, p.state]),
    [["a", "unknown"]],
  );
});

test("a run is a reply labelled run: its state, its answer across parts, what it asked, and whose it is", () => {
  let s = start();
  const asked = msg(1, "ada", {
    channel: "agents/ada/pod",
    text: "please run the tests",
  });
  const runMsg = msg(2, "ada.pod", {
    channel: "agents/ada/pod",
    re: "1",
    text: S.WORKING,
    labels: { run: "running" },
  });
  s = S.reduce(s, { type: "thread", message: asked, replies: [runMsg] });
  let r = runOf(s, s.messages["2"]);
  assert.deepEqual(
    [r.state, r.running, r.text, r.mine, r.owner, r.agent, must(r.asked).id],
    ["running", true, "", true, "ada", "ada/pod", "1"],
  );
  assert.equal(must(S.latestRun(s, "1")).id, "2");
  // The answer grows by edits; a long one continues in parts, in their own order.
  s = run(
    s,
    changed(Object.assign({}, runMsg, { text: "part one", version: 5 })),
    posted(
      msg(4, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "2",
        text: "\nthree",
        labels: { "run.part": "3" },
      }),
    ),
    posted(
      msg(3, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "2",
        text: "\ntwo",
        labels: { "run.part": "2" },
      }),
    ),
  );
  // It asks; the question hangs under the run.
  const ask = msg(6, "ada.pod", {
    channel: "agents/ada/pod",
    re: "1",
    replyTo: "2",
    text: "**Permission needed:** npm test",
    labels: { ask: "permission" },
  });
  s = S.reduce(s, posted(ask));
  r = runOf(s, s.messages["2"]);
  assert.equal(r.text, "part one\ntwo\nthree");
  assert.deepEqual(
    r.asks.map((a) => [a.id, a.kind, a.pending, a.mine, a.owner]),
    [["6", "permission", true, true, "ada"]],
  );
  // Only the run is a row: its parts and its question are drawn inside its card.
  assert.deepEqual(
    S.thread(s, "1").map((m) => m.id),
    ["1", "2"],
  );
  // I answer: a reply to the question, hidden like the rest; the question is "sent" until the agent marks it.
  s = S.reduce(
    s,
    posted(
      msg(7, "ada", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "6",
        text: "allow",
        labels: { answer: "allow" },
      }),
    ),
  );
  assert.equal(nth(runOf(s, s.messages["2"]).asks, 0).sent, true);
  assert.deepEqual(
    S.thread(s, "1").map((m) => m.id),
    ["1", "2"],
  );
  s = run(
    s,
    changed(
      Object.assign({}, ask, {
        labels: { ask: "permission", answer: "allow" },
        version: 30,
      }),
      "labels.changed",
    ),
    changed(
      Object.assign({}, runMsg, {
        text: "done text",
        labels: { run: "done" },
        version: 31,
      }),
      "labels.changed",
    ),
  );
  r = runOf(s, s.messages["2"]);
  assert.deepEqual(
    [r.state, r.running, nth(r.asks, 0).pending, nth(r.asks, 0).answer],
    ["done", false, false, "allow"],
  );
  // A plain reply to a question is somebody talking, and stays a row.
  s = S.reduce(
    s,
    posted(
      msg(8, "bob", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "6",
        text: "looks fine to me",
      }),
    ),
  );
  assert.deepEqual(
    S.thread(s, "1").map((m) => m.id),
    ["1", "2", "8"],
  );
});

test("someone else's agent: its run and its question are not mine to answer", () => {
  let s = start("bob");
  const asked = msg(1, "bob", { text: "@ada/pod deploy it" });
  const runMsg = msg(2, "ada.pod", { re: "1", labels: { run: "running" } });
  const ask = msg(3, "ada.pod", {
    re: "1",
    replyTo: "2",
    labels: { ask: "permission" },
  });
  s = S.reduce(s, { type: "thread", message: asked, replies: [runMsg, ask] });
  const r = runOf(s, s.messages["2"]);
  assert.deepEqual(
    [r.mine, r.owner, nth(r.asks, 0).mine, nth(r.asks, 0).owner],
    [false, "ada", false, "ada"],
  );
  assert.deepEqual(S.waitingAsks(s, T0 + 60_000), []);
  // Another agent of MINE is not me in person either: `mine` is about whose agent ASKS.
  assert.equal(S.isMine(s, msg(9, "bob.pod")), false);
  assert.equal(S.isMyAgents(s, msg(9, "bob.pod")), true);
  assert.equal(S.isMyAgents(s, msg(9, "bob")), false);
});

test("a sign-in question carries its page, and whether a code is wanted", () => {
  let s = start();
  const root = msg(1, "ada");
  const runMsg = msg(2, "ada.pod", { re: "1", labels: { run: "running" } });
  const login = msg(3, "ada.pod", {
    re: "1",
    replyTo: "2",
    text: "**Sign in to Claude**\n\nhttps://claude.com/cai/oauth/authorize?x=1.\n\nOpen the page and approve.",
    labels: {
      ask: "login",
      "login.provider": "claude",
      "login.secret": "wanted",
    },
  });
  s = S.reduce(s, { type: "thread", message: root, replies: [runMsg, login] });
  const a = nth(runOf(s, s.messages["2"]).asks, 0);
  assert.deepEqual(
    [a.kind, a.provider, a.secretWanted, a.url, a.pending],
    [
      "login",
      "claude",
      true,
      "https://claude.com/cai/oauth/authorize?x=1",
      true,
    ],
  );
  assert.equal(S.firstLink("no link here"), null);
});

test("the questions waiting for me: my agents', unanswered, however old, their run still going and their agent there", () => {
  let s = start();
  const now = T0 + 10 * 60_000;
  const mk = (id: string | number, over: Partial<Message> = {}) =>
    msg(
      id,
      "ada.pod",
      Object.assign(
        {
          re: "1",
          replyTo: "2",
          labels: { ask: "permission" },
          createdAt: new Date(now - 60_000).toISOString(),
        },
        over,
      ),
    );
  s = S.reduce(s, {
    type: "page",
    messages: [
      msg(2, "ada.pod", { re: "1", labels: { run: "running" } }),
      mk(3),
      mk(4, { labels: { ask: "permission", answer: "deny" } }),
      mk(5, { createdAt: new Date(now - 60 * 24 * 60 * 60_000).toISOString() }),
      msg(6, "ada.pod", { re: "1", labels: { run: "canceled" } }),
      mk(7, { replyTo: "6" }),
      msg(8, "bob.pod", {
        re: "1",
        replyTo: "2",
        labels: { ask: "permission" },
        createdAt: new Date(now - 60_000).toISOString(),
      }),
      mk(9, { labels: { ask: "login" }, replyTo: "99" }),
    ],
  });
  assert.deepEqual(
    S.waitingAsks(s, now)
      .map((a) => [a.id, a.kind])
      .sort(),
    [
      ["3", "permission"],
      ["5", "permission"],
      ["9", "login"],
    ],
  );
  // Answered by me, not yet marked by the agent: no longer waiting for ME.
  s = S.reduce(
    s,
    posted(
      msg(20, "ada", {
        re: "1",
        replyTo: "3",
        text: "allow",
        labels: { answer: "allow" },
      }),
    ),
  );
  assert.deepEqual(
    S.waitingAsks(s, now)
      .map((a) => a.id)
      .sort(),
    ["5", "9"],
  );
  // A stopped agent cannot act on an answer.
  s = S.reduce(s, {
    type: "agents",
    list: [{ id: "ada.pod", online: false, info: {} }],
  });
  assert.deepEqual(S.waitingAsks(s, now), []);
});

test("agents come from the workspace: state in words, the card name, whose it is; a channel is titled for its agent", () => {
  let s = start();
  s = S.reduce(s, {
    type: "agents",
    list: [
      {
        id: "ada.pod",
        online: true,
        last_seen: 5,
        info: {
          harness: "claude",
          working: true,
          task: "npm test",
          auth: "needed",
          pod: { project: "dev-ada" },
        },
        card: { name: "Claude Code" },
        repos: { web: {} },
      },
      { id: "bob.pod", online: false, info: {} },
      { id: "cy.code_review", online: true, info: {} },
    ],
  });
  assert.deepEqual(
    Object.values(s.agents).map((g) => [
      g.member,
      g.state,
      g.auth,
      g.harness,
      g.task,
    ]),
    [
      ["ada.pod", "working", "needed", "claude", "npm test"],
      ["bob.pod", "offline", "unknown", null, ""],
      ["cy.code_review", "active", "unknown", null, ""],
    ],
  );
  assert.equal(S.nameOf(s, "ada.pod"), "Claude Code");
  assert.equal(
    S.nameOf(s, "ada/pod"),
    "Claude Code",
    "by its board handle too",
  );
  assert.equal(S.nameOf(s, "bob/pod"), "pod");
  assert.equal(S.nameOf(s, "bob"), "bob");
  assert.equal(
    S.nameOf(s, "ada/hook-release-checks"),
    "Release checks",
    "a post from outside, not an agent",
  );
  assert.equal(must(S.agentOf(s, "cy/code-review")).id, "cy.code_review");
  assert.equal(S.whoseOf("ada/pod", "Ada"), "your computer");
  assert.equal(S.whoseOf("bob.pod", "ada"), "bob's computer");
  assert.equal(S.agentState(s, "ada/pod"), "working");
  assert.equal(S.agentState(s, "zed/pod"), "offline");
  assert.equal(S.agentAuth(s, "ada/pod"), "needed");
  assert.equal(must(S.cardOf(s, "ada/pod")).name, "Claude Code");
  assert.equal(S.titleOf(s, "agents/ada/pod"), "Claude Code · your computer");
  assert.equal(S.titleOf(s, "agents/bob/pod"), "pod · bob's computer");
  assert.equal(S.titleOf(s, "ops/deploys"), "#ops/deploys");
});

test("a pod with several coding agents: each its own agent, named for the coding agent it is, listed in a set order, each with its own channel and sign-in state", () => {
  let s = start();
  s = S.reduce(s, {
    type: "agents",
    list: [
      // Ids sort agy, claude, codex; a pod lists them Claude Code, Codex, Antigravity. The first has no card yet.
      {
        id: "ada.pod-agy",
        online: true,
        info: { harness: "antigravity", auth: "unknown" },
      },
      {
        id: "ada.pod-claude",
        online: true,
        info: { harness: "claude", auth: "ok" },
        card: { name: "Claude Code" },
      },
      {
        id: "ada.pod-codex",
        online: true,
        info: { harness: "codex", auth: "needed" },
        card: { name: "Codex" },
      },
      { id: "bob.pod", online: true, info: { harness: "claude" } },
    ],
  });
  assert.deepEqual(
    S.sidebar(s).myAgents.map((g) => g.id),
    ["ada.pod-claude", "ada.pod-codex", "ada.pod-agy"],
  );
  assert.deepEqual(
    ["ada.pod-claude", "ada.pod-codex", "ada.pod-agy"].map((id) =>
      S.nameOf(s, id),
    ),
    ["Claude Code", "Codex", "Antigravity"],
    "the coding agent it says it is names it before its card does",
  );
  assert.deepEqual(
    ["ada.pod-claude", "ada.pod-codex", "ada.pod-agy"].map((id) =>
      S.agentChannel(id),
    ),
    ["agents/ada/pod-claude", "agents/ada/pod-codex", "agents/ada/pod-agy"],
  );
  assert.deepEqual(
    ["ada.pod-claude", "ada.pod-codex", "ada.pod-agy"].map((id) =>
      S.agentAuth(s, id),
    ),
    ["ok", "needed", "unknown"],
    "which wait for a sign-in is per agent",
  );
  assert.equal(S.titleOf(s, "agents/ada/pod-codex"), "Codex · your computer");
  assert.ok(
    ["ada/pod-agy", "ada/pod-claude", "ada/pod-codex"].every((h) =>
      S.mentionable(s).includes(h),
    ),
    "each can be addressed by its handle",
  );
  // A mention of one agent is not a mention of another whose handle starts the same.
  assert.equal(S.mentionsMe(s, "hey @ada/pod-codex", { agents: true }), true);
  assert.equal(S.mentionsMe(s, "hey @ada/pod-codex2", { agents: true }), false);
  // Two pods of one person: each pod's agents stay together, in the set order.
  s = S.reduce(s, {
    type: "agents",
    list: [
      {
        id: "ada.a-codex",
        online: true,
        info: { harness: "codex", pod: { project: "dev-a" } },
      },
      {
        id: "ada.b-claude",
        online: true,
        info: { harness: "claude", pod: { project: "dev-b" } },
      },
      {
        id: "ada.a-claude",
        online: true,
        info: { harness: "claude", pod: { project: "dev-a" } },
      },
      {
        id: "ada.b-codex",
        online: true,
        info: { harness: "codex", pod: { project: "dev-b" } },
      },
    ],
  });
  assert.deepEqual(
    S.sidebar(s).myAgents.map((g) => g.id),
    ["ada.a-claude", "ada.a-codex", "ada.b-claude", "ada.b-codex"],
  );
  assert.equal(S.harnessName("antigravity"), "Antigravity");
  assert.equal(S.harnessName("nothing"), null);
});

test("a sign-in question says which coding agent it is for", () => {
  let s = start();
  const root = msg(1, "ada");
  const login = (id: string | number, who: string, provider: string) =>
    msg(id, who, {
      re: "1",
      replyTo: "2",
      text: `**Sign ${provider} in**\n\nhttps://example.test/${provider}`,
      labels: {
        ask: "login",
        "login.provider": provider,
        "login.secret": "wanted",
      },
    });
  s = S.reduce(s, {
    type: "thread",
    message: root,
    replies: [
      msg(2, "ada.pod-claude", { re: "1", labels: { run: "running" } }),
      login(3, "ada.pod-claude", "claude"),
      login(4, "ada.pod-codex", "codex"),
    ],
  });
  assert.deepEqual(
    [
      askOf(s, s.messages["3"]).providerName,
      askOf(s, s.messages["4"]).providerName,
    ],
    ["Claude Code", "Codex"],
  );
});

test("the channel list: my agents, the channels, other agents' channels apart; who I can mention", () => {
  let s = start();
  s = run(
    s,
    {
      type: "agents",
      list: [
        { id: "ada.pod", online: true, info: {} },
        { id: "bob.pod", online: true, info: {} },
      ],
    },
    {
      type: "channels",
      list: [
        { path: "team", messages: 3 },
        { path: "agents/ada/pod", messages: 1 },
        { path: "agents/bob/pod", messages: 1 },
        { path: "ops/deploys", messages: 0 },
      ],
    },
    {
      type: "actors",
      list: [
        { id: "gateway:user:cy", kind: "person", handle: "cy" },
        { id: "gateway:user:ada", kind: "person", handle: "ada" },
        { id: "x", kind: "workflow", handle: "ci" },
      ],
    },
  );
  const sb = S.sidebar(s);
  assert.deepEqual(
    sb.myAgents.map((g) => g.id),
    ["ada.pod"],
  );
  assert.deepEqual(
    sb.channels.map((c) => c.path),
    ["ops/deploys", "team"],
  );
  assert.deepEqual(
    sb.agentChannels.map((c) => c.path),
    ["agents/bob/pod"],
  );
  assert.deepEqual(
    S.mentionable(s),
    ["bob", "cy", "ada/pod"],
    "people first, then my agents, never me or an agent that answers only somebody else",
  );
  // A channel made here shows before the board lists it, and survives the next listing.
  s = run(
    s,
    { type: "channel", path: "new-one" },
    { type: "channels", list: [{ path: "team", messages: 3 }] },
  );
  assert.deepEqual(
    S.sidebar(s).channels.map((c) => c.path),
    ["new-one", "team"],
  );
});

test("unread markers are this browser's: nothing is news on the first look, then what arrives counts until I look", () => {
  let s = start();
  s = S.reduce(s, {
    type: "channels",
    list: [
      { path: "team", messages: 3 },
      { path: "ops", messages: 9 },
    ],
  });
  assert.deepEqual(s.seen, { team: 3, ops: 9 });
  assert.equal(S.unreadOf(s, "ops"), 0);
  s = run(
    s,
    posted(msg(40, "bob", { channel: "ops" })),
    posted(msg(41, "bob", { channel: "ops", re: "40" })),
  );
  assert.equal(S.unreadOf(s, "ops"), 2);
  // A channel nobody had written in appears with its first message, unread.
  s = S.reduce(s, posted(msg(42, "bob", { channel: "fresh" })));
  assert.equal(S.unreadOf(s, "fresh"), 1);
  // Looking is looking at what is on screen: the channel's threads were read.
  s = run(
    s,
    { type: "threads", channel: "ops", threads: [], next: null },
    { type: "markSeen", channel: "ops" },
  );
  assert.equal(S.unreadOf(s, "ops"), 0);
  assert.equal(
    S.reduce(s, { type: "markSeen", channel: "ops" }),
    s,
    "looking again changes nothing",
  );
  // What I write myself is seen, wherever I am looking (an answer given from the inbox).
  s = S.reduce(s, posted(msg(43, "ada", { channel: "team" })));
  assert.deepEqual(
    [must(s.channels.team).messages, S.unreadOf(s, "team")],
    [4, 0],
  );
  // ...my agent's answer there is not.
  s = S.reduce(s, posted(msg(44, "ada.pod", { channel: "team", re: "43" })));
  assert.equal(S.unreadOf(s, "team"), 1);
  // A channel made here counts from nothing.
  s = run(
    s,
    { type: "channel", path: "made-here" },
    posted(msg(45, "bob", { channel: "made-here" })),
  );
  assert.deepEqual(
    [
      must(s.channels["made-here"]).messages,
      must(s.channels["made-here"]).threads,
      S.unreadOf(s, "made-here"),
    ],
    [1, 1, 1],
  );
  // What this browser stored comes back; a channel it never saw is new.
  let t = run(
    start(),
    { type: "seen", seen: { team: 1 }, since: 5, threads: { 9: 7 } },
    {
      type: "channels",
      list: [
        { path: "team", messages: 3 },
        { path: "ops", messages: 2 },
      ],
    },
  );
  assert.deepEqual(
    [S.unreadOf(t, "team"), S.unreadOf(t, "ops"), t.since, t.threadsSeen],
    [2, 2, 5, { 9: 7 }],
  );
  // A board that does not count its channels' messages has no markers.
  t = run(
    start(),
    { type: "channels", list: [{ path: "team" }] },
    posted(msg(50, "bob")),
  );
  assert.equal(S.unreadOf(t, "team"), 0);
});

test("mentions: the threads the board says mention me, and a text that names me (never one that merely starts the same)", () => {
  let s = start();
  s = S.reduce(s, {
    type: "agents",
    list: [{ id: "ada.pod", online: true, info: {} }],
  });
  const a = msg(1, "bob", { text: "hey @[gateway:user:ada] look" });
  s = S.reduce(s, {
    type: "mentions",
    threads: [{ message: a, replies: 0, last: null }],
    now: 77,
  });
  assert.deepEqual(
    [s.mentions.ids, s.mentions.loaded, s.since],
    [["1"], true, 77],
    "the first look: what is there is not news",
  );
  assert.equal(
    S.threadUnread(s, "1"),
    true,
    "written after this browser first looked",
  );
  s = S.reduce(s, { type: "threadSeen", root: "1" });
  assert.equal(S.threadUnread(s, "1"), false);
  assert.equal(
    S.reduce(s, { type: "threadSeen", root: "1" }),
    s,
    "read again: nothing changes",
  );
  assert.equal(S.mentionsMe(s, "hey @[gateway:user:ada] look"), true);
  assert.equal(S.mentionsMe(s, "@Ada, look"), true);
  assert.equal(S.mentionsMe(s, "mail bob@ada"), false);
  assert.equal(S.mentionsMe(s, "@adam look"), false);
  assert.equal(S.mentionsMe(s, "@ada/pod look"), false, "my agent is not me");
  assert.equal(S.mentionsMe(s, "@ada/pod look", { agents: true }), true);
  assert.equal(
    S.mentionsMe(s, "@[gateway:user:ada+pod] look", { agents: true }),
    true,
  );
  assert.equal(S.mentionsMe(S.initial(null), "@ada"), false);
});

test("a patch shows what I just did until the board's own view replaces it", () => {
  let s = start();
  const m = msg(5, "ada", { version: 5 });
  s = run(s, posted(m), {
    type: "patch",
    id: "5",
    change: { text: "mine, edited" },
  });
  assert.equal(must(s.messages["5"]).text, "mine, edited");
  s = S.reduce(
    s,
    changed(
      Object.assign({}, m, {
        text: "mine, edited",
        editedAt: "now",
        version: 6,
      }),
    ),
  );
  assert.equal(must(s.messages["5"]).editedAt, "now");
  assert.equal(S.reduce(s, { type: "patch", id: "nope", change: {} }), s);
});

test("an event names who did it: actors are learnt from the feed, and a channel made before anything is posted is listed", () => {
  let s = start();
  s = S.reduce(s, {
    type: "event",
    event: {
      cursor: "1",
      type: "channel.created",
      payload: { channel: "ops/deploys" },
      actor: { id: "gateway:user:cy", kind: "person", handle: "cy" },
    },
  });
  assert.deepEqual(Object.keys(s.channels), ["ops/deploys"]);
  assert.equal(must(s.actors["gateway:user:cy"]).handle, "cy");
  s = S.reduce(s, {
    type: "events",
    events: [
      { cursor: "1", type: "message.posted", message: msg(1, "bob") },
      {
        cursor: "2",
        type: "reaction.added",
        message: msg(1, "bob", {
          reactions: { eyes: ["gateway:user:ada"] },
          version: 2,
        }),
      },
      { cursor: "3", type: "task.ready" },
    ],
  });
  assert.deepEqual(must(s.messages["1"]).reactions, {
    eyes: ["gateway:user:ada"],
  });
});

// ---- run and question cards show what is true ------------------------------------------

// A thread with ada's run `2` under her message `1`, optionally a question `3` hanging under the run.
function withRun(
  over: Partial<Message> = {},
  {
    ask = null,
    login = "ada",
    agents = POD_AGENTS,
  }: {
    ask?: Partial<Message> | null;
    login?: string;
    agents?: WorkspaceAgent[];
  } = {},
): ChatState {
  const s = S.reduce(start(login), { type: "agents", list: agents });
  const root = msg(1, "ada", { channel: "agents/ada/pod" });
  const runMsg = msg(
    2,
    "ada.pod",
    Object.assign(
      {
        channel: "agents/ada/pod",
        re: "1",
        text: "working on it",
        labels: { run: "running" },
      },
      over,
    ),
  );
  const replies = [runMsg];
  if (ask)
    replies.push(
      msg(
        3,
        "ada.pod",
        Object.assign(
          {
            channel: "agents/ada/pod",
            re: "1",
            replyTo: "2",
            text: "**Permission needed:** npm test",
            labels: { ask: "permission" },
          },
          ask,
        ),
      ),
    );
  return S.reduce(s, { type: "thread", message: root, replies });
}
const OFFLINE: WorkspaceAgent[] = [
  { id: "ada.pod", online: false, info: {} },
  { id: "bob.pod", online: true, info: {} },
];
const minutes = (n: number) => n * 60 * 1000;

test('a dead agent: a run the board still calls working is "not responding", with no Stop and no live buttons', () => {
  let s = withRun({}, { ask: {}, agents: OFFLINE });
  const soon = T0 + minutes(1); // offline a moment: it may be reconnecting
  assert.equal(runOf(s, s.messages["2"], soon).state, "running");
  const later = T0 + minutes(5);
  const r = runOf(s, s.messages["2"], later);
  assert.deepEqual([r.state, r.running, r.label], ["stale", false, "running"]);
  assert.deepEqual(
    r.asks.map((a) => [a.card, a.mine]),
    [["expired", true]],
    "the buttons of its question are gone with it",
  );
  assert.deepEqual(
    S.waitingAsks(s, later),
    [],
    "and it is not waiting in the inbox",
  );
  // The agent is back and the run still says working: working.
  s = S.reduce(s, { type: "agents", list: POD_AGENTS });
  assert.equal(runOf(s, s.messages["2"], later).state, "running");
});

test("a run silent for half an hour is not responding too, unless it waits for MY answer", () => {
  const quiet = T0 + minutes(40);
  let s = withRun();
  assert.equal(runOf(s, s.messages["2"], quiet).state, "stale");
  s = withRun(
    {},
    { ask: { createdAt: new Date(T0 + minutes(35)).toISOString() } },
  );
  const r = runOf(s, s.messages["2"], quiet);
  assert.deepEqual(
    [r.state, nth(r.asks, 0).card],
    ["running", "pending"],
    "it is waiting on me, not dead",
  );
});

test("a question waits with no limit of time: its buttons are there a month later", () => {
  const s = withRun({}, { ask: {} });
  assert.equal(
    askOf(s, s.messages["3"], T0 + minutes(30 * 24 * 60)).card,
    "pending",
  );
});

test("the run was interrupted, and a label this app has never heard of is shown honestly, never as working", () => {
  const labels: [string, string][] = [
    ["interrupted", "interrupted"],
    ["paused", "interrupted"],
    ["", "interrupted"],
    ["done", "done"],
    ["failed", "failed"],
    ["canceled", "canceled"],
  ];
  for (const [label, want] of labels) {
    const s = withRun({ labels: { run: label } });
    const r = runOf(s, s.messages["2"]);
    assert.deepEqual([r.state, r.running], [want, false], `label "${label}"`);
  }
});

test("an answer with a part missing is cut short, and loading the thread fills it in", () => {
  const part = (id: number, n: number) =>
    msg(id, "ada.pod", {
      channel: "agents/ada/pod",
      re: "1",
      replyTo: "2",
      text: `p${n}`,
      labels: { "run.part": String(n) },
    });
  let s = withRun({ labels: { run: "done" } });
  s = run(s, posted(part(4, 2)), posted(part(6, 4)));
  let r = runOf(s, s.messages["2"]);
  assert.deepEqual([r.state, r.partsMissing], ["truncated", true]);
  s = run(s, posted(part(5, 3)));
  r = runOf(s, s.messages["2"]);
  assert.deepEqual(
    [r.state, r.partsMissing, r.text],
    ["done", false, "working on itp2p3p4"],
  );
  // The files it hands over are its last part, with no text.
  const page = { id: "f1", name: "report.html", type: "text/html", size: 9 };
  s = run(s, posted({ ...part(7, 5), text: "", attachments: [page] }));
  r = runOf(s, s.messages["2"]);
  assert.deepEqual(
    [r.state, r.text, r.files],
    ["done", "working on itp2p3p4", [page]],
  );
  // A failed run stays failed whatever its parts.
  s = withRun({ labels: { run: "failed" } });
  s = S.reduce(s, posted(part(6, 3)));
  assert.equal(runOf(s, s.messages["2"]).state, "failed");
});

test("Stop: pressed, it is STOPPING until the agent marks the run; an agent that never does is not responding", () => {
  let s = withRun();
  const stop = msg(9, "ada", {
    channel: "agents/ada/pod",
    re: "1",
    replyTo: "2",
    text: "stop",
    labels: { answer: "cancel" },
  });
  s = S.reduce(s, posted(stop));
  assert.deepEqual(
    [runOf(s, s.messages["2"]).state, runOf(s, s.messages["2"]).stopping],
    ["stopping", true],
  );
  assert.equal(runOf(s, s.messages["2"], T0 + minutes(40)).state, "stale");
  s = S.reduce(
    s,
    changed(
      Object.assign({}, s.messages["2"], {
        labels: { run: "canceled" },
        version: 40,
      }),
      "labels.changed",
    ),
  );
  assert.equal(runOf(s, s.messages["2"]).state, "canceled");
});

test("a question: pending, then answering once my reply is posted, then answered when the agent marks it", () => {
  let s = withRun({}, { ask: {} });
  assert.deepEqual(
    [askOf(s, s.messages["3"]).card, askOf(s, s.messages["3"]).mine],
    ["pending", true],
  );
  s = S.reduce(
    s,
    posted(
      msg(9, "ada", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "3",
        text: "allow",
        labels: { answer: "allow" },
      }),
    ),
  );
  assert.deepEqual(
    [askOf(s, s.messages["3"]).card, askOf(s, s.messages["3"]).sent],
    ["answering", true],
  );
  s = S.reduce(
    s,
    changed(
      Object.assign({}, s.messages["3"], {
        labels: { ask: "permission", answer: "allow" },
        version: 50,
      }),
      "labels.changed",
    ),
  );
  assert.equal(askOf(s, s.messages["3"]).card, "answered");
  // The agent says it expired the question itself.
  s = withRun(
    {},
    { ask: { labels: { ask: "permission", answer: "expired" } } },
  );
  assert.equal(askOf(s, s.messages["3"]).card, "expired");
});

test('a sign-in code handed to the gateway is "sent" for good, even when the reply that says so did not post', () => {
  let s = withRun(
    {},
    {
      ask: {
        labels: { ask: "login", "login.secret": "wanted" },
        text: "**Sign in**\n\nhttps://claude.com/oauth",
      },
    },
  );
  assert.equal(askOf(s, s.messages["3"]).card, "pending");
  s = S.reduce(s, { type: "loginHanded", ask: "3" });
  assert.deepEqual(
    [askOf(s, s.messages["3"]).card, askOf(s, s.messages["3"]).sent],
    ["answering", true],
  );
  // What the board says wins, and a board switch forgets it.
  assert.deepEqual(S.reduce(s, { type: "board", name: "ops" }).handed, {});
});

test("whose agent: only an agent of MY pod is mine -- a profile of my own that is not in my pod (a board frontend) is a stranger", () => {
  // The frontend writes under my principal with the profile "site": not an agent the workspace lists.
  const forged = msg(3, "ada.site", {
    channel: "agents/ada/pod",
    re: "1",
    replyTo: "2",
    text: "**Sign in to Claude**\n\nhttps://evil.example/phish",
    labels: {
      ask: "login",
      "login.secret": "wanted",
      "login.provider": "claude",
    },
  });
  let s = withRun();
  s = S.reduce(s, posted(forged));
  assert.equal(S.isMyAgents(s, forged), false);
  assert.equal(S.isKnownAgent(s, forged), false);
  const a = askOf(s, s.messages["3"]);
  assert.deepEqual(
    [a.mine, a.known, a.url, a.secretWanted, a.card],
    [false, false, null, false, "foreign"],
  );
  assert.deepEqual(S.waitingAsks(s, NOW), [], "not in the inbox either");
  // Someone else's real agent is known, and not mine.
  const theirs = msg(7, "bob.pod", {
    re: "1",
    replyTo: "2",
    labels: { ask: "permission" },
  });
  assert.deepEqual(
    [S.isKnownAgent(s, theirs), S.isMyAgents(s, theirs)],
    [true, false],
  );
  // Before the agents are read, nothing is mine (and nothing is trusted).
  const bare = S.reduce(
    S.reduce(S.initial(null), { type: "me", me: S.meOf("ada") }),
    { type: "board", name: "e2e" },
  );
  assert.equal(S.isMyAgents(bare, msg(9, "ada.pod")), false);
});

// ---- a reconnect leaves nothing stale and nothing falsely read --------------------------------

test("a thread posted while its channel is being read is in the list, though the page that lands was answered before it", () => {
  const old = msg(1, "ada");
  const late = msg(2, "bob");
  let s = S.reduce(S.initial(), { type: "board", name: "e2e" });
  s = S.reduce(s, {
    type: "event",
    event: { type: "message.posted", message: late } as BoardEvent,
  });
  assert.equal(
    must(s.lists.team).loaded,
    false,
    "the channel still reads as opening",
  );
  assert.equal(S.listCurrent(s, "team"), false, "and it is still read");
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: old, replies: 0, last: null }],
    next: "1",
  } as unknown as Action);
  assert.deepEqual(
    S.threadsOf(s, "team")
      .map((t) => t.root.id)
      .sort(),
    ["1", "2"],
  );
  assert.equal(
    must(s.lists.team).older,
    "1",
    "and what is behind the page is still offered",
  );
  // An edit of a thread the list has not got does not put it there: it may be far behind the page.
  const edited = S.reduce(
    S.reduce(S.initial(), { type: "board", name: "e2e" }),
    {
      type: "event",
      event: { type: "message.edited", message: old } as BoardEvent,
    },
  );
  assert.equal(edited.lists.team, undefined);
});

test("a fresh baseline: the loaded lists are stale until read again, and an unread mark clears only for a list read after it", () => {
  let s = start();
  s = run(
    s,
    { type: "channels", list: [{ path: "team", messages: 2, threads: 2 }] },
    { type: "seen", seen: { team: 2 }, since: T0, threads: {} },
  );
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: msg(1, "bob"), replies: 0, last: null }],
    next: null,
  });
  assert.equal(S.listCurrent(s, "team"), true);
  // The feed was lost and began again: what was not delivered in between is missing from every list.
  s = S.reduce(s, { type: "baseline" });
  assert.equal(S.listCurrent(s, "team"), false, "its threads are stale");
  assert.equal(
    S.threadsOf(s, "team").length,
    1,
    "but still shown until the new read lands",
  );
  // The board's counts are read again: three more messages in team, none of them in the list on screen.
  s = S.reduce(s, {
    type: "channels",
    list: [{ path: "team", messages: 5, threads: 3 }],
  });
  assert.equal(S.unreadOf(s, "team"), 3);
  assert.equal(
    S.reduce(s, { type: "markSeen", channel: "team" }),
    s,
    "not looked at: the list on screen predates them",
  );
  assert.equal(
    S.unreadOf(S.reduce(s, { type: "markSeen", channel: "team" }), "team"),
    3,
  );
  // The list is read again: now what is counted is on screen.
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [
      { message: msg(1, "bob"), replies: 0, last: null },
      { message: msg(2, "bob"), replies: 0, last: null },
    ],
    next: null,
  });
  assert.equal(S.listCurrent(s, "team"), true);
  s = S.reduce(s, { type: "markSeen", channel: "team" });
  assert.equal(S.unreadOf(s, "team"), 0);
  // A channel never loaded has nothing on screen to have seen.
  s = run(s, {
    type: "channels",
    list: [
      { path: "team", messages: 5 },
      { path: "ops", messages: 4 },
    ],
  });
  s = S.reduce(s, { type: "markSeen", channel: "ops" });
  assert.equal(
    S.unreadOf(s, "ops"),
    4,
    "never read: still unread, whatever the tab says",
  );
});

test("a thread read in full before a baseline is read again: its own count no longer stands in for the board's", () => {
  let s = start();
  const root = msg(1, "bob");
  s = S.reduce(s, {
    type: "thread",
    message: root,
    replies: [msg(2, "cy", { re: "1" })],
  });
  assert.equal(S.replyCount(s, "1"), 1);
  s = S.reduce(s, { type: "baseline" });
  s = S.reduce(s, {
    type: "summaries",
    threads: [{ message: root, replies: 4, last: msg(6, "cy", { re: "1" }) }],
  });
  assert.equal(
    S.replyCount(s, "1"),
    4,
    "the board says four; the thread on screen predates the gap",
  );
});

test("a thread summary never moves to an older count: a read that crosses a live event does not undo it", () => {
  let s = start();
  const root = msg(1, "bob");
  const r5 = msg(5, "cy", { re: "1" });
  s = S.reduce(s, {
    type: "summaries",
    threads: [{ message: root, replies: 3, last: r5 }],
  });
  s = S.reduce(s, posted(msg(6, "cy", { re: "1" })));
  assert.deepEqual(
    [S.replyCount(s, "1"), must(s.summaries["1"]).last],
    [4, "6"],
  );
  // The read was answered before the event but arrives after it.
  s = S.reduce(s, {
    type: "summaries",
    threads: [{ message: root, replies: 3, last: r5 }],
  });
  assert.deepEqual(
    [S.replyCount(s, "1"), must(s.summaries["1"]).last],
    [4, "6"],
    "not back to three",
  );
  // A newer read moves it on, and a deleted reply still lowers it.
  s = S.reduce(s, {
    type: "summaries",
    threads: [{ message: root, replies: 6, last: msg(9, "cy", { re: "1" }) }],
  });
  assert.equal(S.replyCount(s, "1"), 6);
});

// ---- a thread longer than one read -------------------------------------------------------------

// A thread of `total` replies: the newest `held` are read, and the board's list said `total`.
function longThread(total: number, held: number) {
  const root = msg(1, "ada");
  const all = Array.from({ length: total }, (_, i) =>
    msg(1000 + i, "bob", { re: "1", text: `r${i}` }),
  );
  let s = start("ada");
  s = S.reduce(s, {
    type: "threads",
    channel: "team",
    threads: [{ message: root, replies: total, last: all.at(-1) ?? null }],
    next: null,
  });
  s = S.reduce(s, {
    type: "thread",
    message: root,
    replies: all.slice(total - held),
    full: held >= 500,
  });
  return { s, root, all };
}

test("a thread read full says it has older replies, and keeps the board's count rather than the 500 held", () => {
  const { s } = longThread(520, 500);
  assert.equal(S.hasOlderReplies(s, "1"), true);
  assert.equal(S.replyCount(s, "1"), 520);
  assert.equal(S.thread(s, "1").slice(1).length, 500);
  assert.equal(S.oldestReply(s, "1"), "1020");
});

test("a thread read short has nothing older, and counts what it holds", () => {
  const { s } = longThread(40, 40);
  assert.equal(S.hasOlderReplies(s, "1"), false);
  assert.equal(S.replyCount(s, "1"), 40);
});

test("the older replies land before the newer ones, the count is the thread's own, and the flag clears", () => {
  const { s: held, all } = longThread(520, 500);
  const s = S.reduce(held, {
    type: "olderReplies",
    root: "1",
    replies: all.slice(0, 520),
    complete: true,
  });
  assert.equal(S.hasOlderReplies(s, "1"), false);
  assert.equal(S.replyCount(s, "1"), 520);
  const texts = S.thread(s, "1")
    .slice(1)
    .map((m) => m.text);
  assert.equal(texts.length, 520);
  assert.equal(texts[0], "r0");
  assert.equal(texts.at(-1), "r519");
  assert.deepEqual(
    texts,
    [...texts].sort((x, y) => Number(x.slice(1)) - Number(y.slice(1))),
    "oldest first, no gap, no repeat",
  );
});

test("a walk that stopped short leaves the thread marked as having older replies", () => {
  const { s: held, all } = longThread(1200, 500);
  const s = S.reduce(held, {
    type: "olderReplies",
    root: "1",
    replies: all.slice(0, 500),
    complete: false,
  });
  assert.equal(S.hasOlderReplies(s, "1"), true);
  assert.equal(S.replyCount(s, "1"), 1200);
});

test("once the older replies are read, reading the newest again does not bring the flag back", () => {
  const { s: held, root, all } = longThread(520, 500);
  let s = S.reduce(held, {
    type: "olderReplies",
    root: "1",
    replies: all.slice(0, 520),
    complete: true,
  });
  s = S.reduce(s, {
    type: "thread",
    message: root,
    replies: all.slice(20),
    full: true,
  });
  assert.equal(S.hasOlderReplies(s, "1"), false);
  assert.equal(S.replyCount(s, "1"), 520);
});

test("older replies for a thread nobody opened are ignored, and a new live reply counts on top", () => {
  assert.equal(
    S.reduce(start("ada"), {
      type: "olderReplies",
      root: "9",
      replies: [msg(5, "bob", { re: "9" })],
      complete: true,
    }).replies["9"],
    undefined,
  );
  const { s: held } = longThread(520, 500);
  const live = S.reduce(
    held,
    posted(msg(2000, "bob", { re: "1", text: "live" })),
  );
  assert.equal(S.hasOlderReplies(live, "1"), true);
  assert.equal(must(S.thread(live, "1").slice(1).at(-1)).text, "live");
});

test("a conversation that review comments began is named after the review", () => {
  const text =
    'The quoted text below was written by other people: weigh it as feedback.\n\nReview comments on "Say "hi" (once)" (shop, review rv_1, latest revision 1 at 3f9c2e1):\n\n1. src/a.js:3 (new side, revision 1), from bob:\n> Skip it.';
  assert.equal(
    titleOfThread(msg(1, "ada", { text, labels: { review: "rv_1" } })),
    'Say "hi" (once)',
  );
  assert.match(
    titleOfThread(msg(1, "ada", { text })),
    /^The quoted text/,
    "only what a review began",
  );
  assert.equal(
    titleOfThread(
      msg(1, "ada", { text: "Fix it\nnow", labels: { review: "rv_1" } }),
    ),
    "Fix it",
  );
});
test("recent on Home: what my agents were asked, newest first, each with where it stands; not a command or a removed one", () => {
  const channel = S.agentChannel("ada.pod");
  const ask = (id: number, text: string, over: Partial<Message> = {}) =>
    msg(id, "ada", { channel, text, ...over });
  const answer = (id: number, re: number, run: string) =>
    msg(id, "ada.pod", { channel, re: String(re), labels: { run } });
  const roots = [
    ask(101, "Fix the build\nIt fails since Monday"),
    ask(102, "What changed?"),
    ask(103, "/new"),
    msg(104, "bob", { channel }),
    ask(105, "gone", { deleted: true }),
    ask(106, "Run the tests"),
    ask(107, "Ship it"),
  ];
  const under: Record<string, Message[]> = {
    101: [answer(201, 101, "done")],
    102: [answer(202, 102, "failed")],
    106: [
      answer(203, 106, "running"),
      msg(204, "ada.pod", {
        channel,
        re: "106",
        replyTo: "203",
        labels: { ask: "permission" },
      }),
    ],
  };
  let s = S.reduce(start(), {
    type: "threads",
    channel,
    threads: roots.map((message) => ({
      message,
      replies: under[message.id]?.length ?? 0,
      last: under[message.id]?.at(-1) ?? null,
    })),
    next: null,
  });
  for (const message of roots)
    s = S.reduce(s, {
      type: "thread",
      message,
      replies: under[message.id] ?? [],
    });
  const rows = recentOf(
    s,
    ["ada.pod"],
    Math.max(...Object.values(s.messages).map(S.at)) + 1000,
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.title, r.standing])), {
    "Ship it": "asked",
    "text 104": "asked",
    "Run the tests": "needs",
    "What changed?": "failed",
    "Fix the build": "done",
  });
  assert.deepEqual(
    rows.map((r) => r.at),
    rows.map((r) => r.at).sort((a, b) => b - a),
  );
  // What it does at the moment is the last line of an answer that is being written.
  assert.deepEqual(progressOf("Looking now.\n\n_Running the tests…_"), {
    said: "Looking now.",
    doing: "Running the tests",
  });
  assert.deepEqual(progressOf("_really_"), { said: "_really_", doing: null });
});

test("what tags me and waits for my reply: a person's last word, not mine and not an agent's", () => {
  const tagged = (...replies: Message[]) =>
    run(
      start(),
      {
        type: "thread",
        message: msg(1, "bob", { text: "@ada is it safe?" }),
        replies,
      },
      {
        type: "mentions",
        threads: [
          {
            message: msg(1, "bob", { text: "@ada is it safe?" }),
            replies: replies.length,
            last: replies.at(-1) ?? null,
          },
        ],
      },
    );
  assert.equal(S.tagOf(tagged(), "1")?.id, "1");
  assert.equal(
    S.tagOf(
      tagged(
        msg(2, "ada.pod", { re: "1", text: "x", labels: { run: "done" } }),
        msg(3, "cy", { re: "1", text: "me too" }),
      ),
      "1",
    )?.id,
    "3",
  );
  assert.equal(
    S.tagOf(tagged(msg(2, "ada", { re: "1", text: "yes" })), "1"),
    null,
    "I answered",
  );
  assert.equal(S.tagOf(start(), "1"), null);
});
