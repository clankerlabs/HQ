// test/reply-draft.test.ts -- where my agent's draft of a reply stands, read off the board.
import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import type { Message } from "../src/api/answers.ts";
import type { ChatState } from "../src/chat/chat-store.ts";
import { draftOf, replyIn } from "../src/chat/reply-draft.ts";

const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const msg = (id: number, by: string, over: Partial<Message> = {}): Message =>
  ({
    id: String(id),
    channel: "team",
    text: "",
    re: null,
    replyTo: null,
    version: id,
    createdAt: new Date(T0 + id * 1000).toISOString(),
    by: {
      actor: S.actorOf(by),
      principal: S.actorOf(by.split(".")[0] ?? by),
      handle: S.handleOf(by),
    },
    labels: {},
    attachments: [],
    reactions: {},
    ...over,
  }) as Message;
const tag = msg(5, "bob", { text: "@ada is it safe?" });
const board = (root: Message | null, ...replies: Message[]): ChatState => {
  const s: ChatState = { ...S.initial(null), me: S.meOf("ada") };
  return root ? S.reduce(s, { type: "thread", message: root, replies }) : s;
};
const asked = (id: number): Message =>
  msg(id, "ada", {
    channel: "agents/ada/pod",
    text: "Reply to bob",
    labels: { [S.REPLY_IN]: "team", [S.REPLY_TO]: "5" },
  });
const answer = (text: string, run: string): Message =>
  msg(8, "ada.pod", {
    channel: "agents/ada/pod",
    re: "6",
    text,
    labels: { run, "run.of": "6" },
  });
const stands = (s: ChatState) => {
  const d = draftOf(s, tag, T0 + 9000);
  return d && [d.state, d.text];
};

test("the reply is what follows the line of three dashes, and nothing the agent said on the way", () => {
  assert.equal(
    replyIn("I read the thread.\n\n---\n\nYes.\n\nA day is fine.\n"),
    "Yes.\n\nA day is fine.",
  );
  assert.equal(replyIn("---\nYes.\n---\nAna"), "Yes.\n---\nAna");
  assert.equal(replyIn("I cannot read it."), "");
});

test("a draft stands where its conversation stands", () => {
  assert.equal(stands(board(null)), null);
  assert.deepEqual(stands(board(asked(6))), ["asked", ""]);
  assert.deepEqual(
    stands(board(asked(6), answer("Looking.\n\n_Reading files…_", "running"))),
    ["writing", ""],
  );
  assert.deepEqual(
    stands(board(asked(6), answer("Looking.\n\n---\n\nYes, a d", "running"))),
    ["writing", "Yes, a d"],
  );
  assert.deepEqual(stands(board(asked(6), answer("---\nYes.", "done"))), [
    "ready",
    "Yes.",
  ]);
  assert.deepEqual(
    stands(board(asked(6), answer("I cannot read it.", "done"))),
    ["none", ""],
  );
  assert.deepEqual(stands(board(asked(6), answer("---\nYes, a", "canceled"))), [
    "none",
    "Yes, a",
  ]);
});

test("a draft asked for before I was tagged again is of something else", () => {
  assert.equal(stands(board(asked(4))), null);
});
