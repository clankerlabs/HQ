import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import type { Message } from "../src/api/answers.ts";
import { message } from "./messages.ts";
import {
  inboxItems,
  itemPath,
  type AskItem,
  type InboxItem,
  type MentionItem,
} from "../src/home/inbox.ts";

const NOW = Date.parse("2026-11-25T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const msg = (id: string | number, by: string, over: Partial<Message> = {}) =>
  message(ago(60_000), id, by, over);
// The pods' agents the workspace lists: a question or a run is mine only when its writer is one of them.
const AGENTS: S.Action = {
  type: "agents",
  list: [
    { id: "ada.pod", online: true, info: {} },
    { id: "bob.pod", online: true, info: {} },
  ],
};
/** The item that must be there; the test fails if it is not. */
function found<T extends InboxItem>(
  items: readonly InboxItem[],
  is: (i: InboxItem) => i is T,
): T {
  const item = items.find(is);
  assert.ok(item, "the item is in the inbox");
  return item;
}
const hot = (s: S.ChatState) => inboxItems(s, NOW).filter((i) => i.hot).length;
const isAsk = (i: InboxItem): i is AskItem => i.kind === "ask";
const isMention = (i: InboxItem): i is MentionItem => i.kind === "mention";
const mentionOf = (items: readonly InboxItem[], id: string) =>
  found(items, (i): i is MentionItem => i.kind === "mention" && i.id === id);
const start = () =>
  (
    [
      { type: "me", me: S.meOf("ada") },
      { type: "board", name: "e2e" },
      AGENTS,
      { type: "seen", seen: {}, since: NOW - 10 * 60_000, threads: {} },
    ] satisfies S.Action[]
  ).reduce(S.reduce, S.initial(null));

test("new posts wait on me in a channel where only some write, and nowhere else", () => {
  const channels: S.Action = {
    type: "channels",
    list: [
      { path: "announcements", messages: 3 },
      { path: "general", messages: 3 },
      { path: "agents/bob/pod", messages: 3 },
    ],
  };
  const me = S.meOf("ada", {
    can: {
      "*": ["read", "post"],
      "announcements/": ["read", "react"],
      "agents/bob/": ["read"],
    },
  });
  const s = [channels, { type: "me", me } satisfies S.Action].reduce(
    S.reduce,
    start(),
  );
  const items = inboxItems(s, NOW);
  assert.deepEqual(
    items.map((i) => [i.kind, i.id]),
    [["news", "news:announcements"]],
  );
  assert.equal(
    itemPath(
      "e2e",
      found(items, (i) => i.kind === "news"),
    ),
    "/boards/e2e/c/announcements",
  );
  const read = S.reduce(s, {
    type: "seen",
    seen: { announcements: 3 },
    since: NOW,
    threads: {},
  });
  assert.deepEqual(inboxItems(read, NOW), []);
});

test("the inbox: what my agents ask me, the threads that mention me, my failed runs", () => {
  let s = start();
  s = S.reduce(s, {
    type: "page",
    messages: [
      msg(2, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        labels: { run: "running" },
      }),
      msg(3, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "2",
        labels: { ask: "permission" },
        createdAt: ago(30_000),
      }),
      msg(4, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "2",
        labels: { ask: "login", "login.secret": "wanted" },
        createdAt: ago(20_000),
      }),
      msg(5, "ada.pod", {
        channel: "agents/ada/pod",
        re: "1",
        replyTo: "2",
        labels: { ask: "permission", answer: "allow" },
      }),
      msg(6, "ada.pod", {
        re: "9",
        labels: { run: "failed" },
        createdAt: ago(40_000),
      }),
      msg(7, "ada.pod", {
        re: "9",
        labels: { run: "failed" },
        createdAt: ago(3 * 24 * 3600_000),
      }),
      msg(8, "bob.pod", { re: "9", labels: { run: "failed" } }),
      msg(10, "bob.pod", {
        re: "9",
        replyTo: "8",
        labels: { ask: "permission" },
      }),
    ],
  });
  const called = msg(20, "bob", {
    channel: "ops",
    text: "hey @[gateway:user:ada] look",
    createdAt: ago(5 * 60_000),
  });
  const old = msg(21, "cy", {
    channel: "ops",
    text: "@ada long ago",
    createdAt: ago(3 * 3600_000),
  });
  const own = msg(22, "ada", {
    channel: "agents/ada/pod",
    text: "@ada/pod do it",
    createdAt: ago(50_000),
  });
  const ownRun = msg(23, "ada.pod", {
    channel: "agents/ada/pod",
    re: "22",
    labels: { run: "done" },
    createdAt: ago(45_000),
  });
  s = S.reduce(s, {
    type: "mentions",
    threads: [
      { message: old, replies: 0, last: null },
      { message: called, replies: 0, last: null },
      { message: own, replies: 1, last: ownRun },
    ],
  });
  const items = inboxItems(s, NOW);
  assert.deepEqual(
    items.map((i) => [i.kind, i.id, i.hot]),
    [
      ["login", "ask:4", true],
      ["ask", "ask:3", true],
      ["failed", "failed:6", true],
      ["mention", "mention:20", true],
      ["mention", "mention:21", false],
    ],
  );
  // A row opens where the thing is, and an answer can be given from it.
  const ask = found(items, isAsk);
  assert.deepEqual(
    [ask.ask, ask.channel, ask.root, ask.agent],
    ["3", "agents/ada/pod", "1", "ada/pod"],
  );
  const mention = mentionOf(items, "mention:20");
  assert.deepEqual(
    [mention.channel, mention.root, mention.by],
    ["ops", "20", "bob"],
  );
  assert.equal(hot(s), 4);
  // Reading that thread: the mention is no longer news; the questions still wait.
  s = S.reduce(s, { type: "threadSeen", root: "20" });
  assert.equal(hot(s), 3);
  assert.equal(mentionOf(inboxItems(s, NOW), "mention:20").hot, false);
  // Someone writes there again: it is news again, for that thread alone.
  s = S.reduce(s, {
    type: "event",
    event: {
      cursor: "40",
      type: "message.posted",
      message: msg(40, "bob", {
        channel: "ops",
        re: "20",
        text: "and another thing",
        createdAt: ago(1000),
      }),
    },
  });
  assert.equal(mentionOf(inboxItems(s, NOW), "mention:20").hot, true);
  assert.equal(S.reduce(s, { type: "threadSeen", root: "nope" }), s);
  assert.deepEqual(inboxItems(S.initial(null), NOW), []);
});

test("a mention of me in a reply puts its thread in the inbox, named for who wrote it", () => {
  let s = start();
  const root = msg(30, "ada", { text: "my own thread" });
  const reply = msg(31, "bob", {
    re: "30",
    text: "ping @[gateway:user:ada]",
    createdAt: ago(1000),
  });
  s = S.reduce(s, {
    type: "mentions",
    threads: [{ message: root, replies: 1, last: reply }],
  });
  const i = found(inboxItems(s, NOW), isMention);
  assert.deepEqual(
    [i.kind, i.by, i.hot, i.root],
    ["mention", "bob", true, "30"],
  );
});

test("a review that needs me is one row: its own, and not its board thread beside it", () => {
  const called = msg(30, "bob", {
    channel: "reviews",
    text: "@ada please review",
    labels: { review: "rv_1" },
    createdAt: ago(60_000),
  });
  const other = msg(31, "bob", {
    channel: "reviews",
    text: "@ada a decision",
    labels: { review: "rv_2" },
    createdAt: ago(50_000),
  });
  const s = S.reduce(start(), {
    type: "mentions",
    threads: [
      { message: called, replies: 0, last: null },
      { message: other, replies: 0, last: null },
    ],
  });
  const waiting = {
    id: "rv_1",
    title: "Add a button",
    repo: "web",
    author: "bob",
    author_agent: "bob/pod",
    updated_at: NOW - 1000,
    files: 1,
    added: 2,
    removed: 0,
    asked_in: null,
  };
  const items = inboxItems(s, NOW, [waiting]);
  assert.deepEqual(
    items.map((i) => [i.kind, i.id, i.hot]),
    [
      ["review", "review:rv_1", true],
      ["mention", "mention:31", true],
    ],
  );
  // Both open the review they are about; any other row opens its thread.
  assert.deepEqual(
    items.map((i) => itemPath("e2e", i)),
    ["/reviews/rv_1", "/reviews/rv_2"],
  );
  // One my own agent opened from a conversation of mine is read there; a teammate's agent's is not mine to read there.
  const mine = {
    ...waiting,
    author: "ada",
    author_agent: "ada.pod",
    asked_in: "40",
  };
  assert.equal(
    itemPath(
      "e2e",
      found(inboxItems(s, NOW, [mine]), (i) => i.kind === "review"),
    ),
    "/boards/e2e/c/agents/ada/pod?thread=40",
  );
  assert.equal(
    itemPath(
      "e2e",
      found(
        inboxItems(s, NOW, [{ ...mine, author_agent: "bob.pod" }]),
        (i) => i.kind === "review",
      ),
    ),
    "/reviews/rv_1",
  );
  assert.equal(
    inboxItems(s, NOW).length,
    2,
    "with no review waiting the news of it is a mention",
  );
});

test("a mention in somebody else's thread is named for who called me, with what they said", () => {
  const root = msg(40, "cy", { channel: "ops", text: "the release is out" });
  const reply = msg(41, "bob", {
    channel: "ops",
    re: "40",
    text: "@ada can a cart stay for a day?",
  });
  const s = S.reduce(start(), {
    type: "mentions",
    threads: [{ message: root, replies: 1, last: reply }],
  });
  const i = mentionOf(inboxItems(s, NOW), "mention:40");
  assert.deepEqual([i.by, i.text], ["bob", "@ada can a cart stay for a day?"]);
});
