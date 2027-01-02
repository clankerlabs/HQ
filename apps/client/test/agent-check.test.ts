// test/agent-check.test.ts -- my agent's check of a change, read off the board: where it stands, what it says and suggests.
import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import type { Message } from "../src/api/answers.ts";
import type { ChatState } from "../src/chat/chat-store.ts";
import {
  checkDraft,
  checkerOf,
  checkKey,
  checkOf,
  reviewOf,
} from "../src/review/agent-check.ts";

const REVIEW = { id: "rv_1", repo: "web", revision: 2, head: "abc" };
const T0 = Date.parse("2027-01-02T10:00:00.000Z");
const message = (id: number, by: string, over: Partial<Message>): Message =>
  ({
    id: String(id),
    channel: "agents/ada/pod",
    text: "",
    re: null,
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
const check = (answer: string, run = "done", review = REVIEW) => {
  const s: ChatState = S.reduce(
    { ...S.initial(null), me: S.meOf("ada") },
    {
      type: "thread",
      message: message(1, "ada", {
        labels: { [S.CHECK_OF]: checkKey(REVIEW) },
      }),
      replies: [
        message(2, "ada.pod", {
          re: "1",
          text: answer,
          labels: { run, "run.of": "1" },
        }),
      ],
    },
  );
  const c = checkOf(s, review, T0 + 3000);
  return c && [c.state, c.text, c.suggests];
};
const block = (json: string) => `It is fine.\n\`\`\`verdict\n${json}\n\`\`\``;

test("what the agent says stands without its block, which is what it suggests", () => {
  assert.deepEqual(check(block('{"decision": "approved", "words": ""}')), [
    "ready",
    "It is fine.",
    { decision: "approved", words: "" },
  ]);
  assert.deepEqual(
    check(block('{"decision": "changes_requested", "words": " Shorter. "}')),
    [
      "ready",
      "It is fine.",
      { decision: "changes_requested", words: "Shorter." },
    ],
  );
  assert.deepEqual(check("It is fine."), ["ready", "It is fine.", null]);
  assert.deepEqual(
    check(block('{"decision": "approved"'), "running"),
    ["writing", "It is fine.", null],
    "nothing is suggested before it is done",
  );
});

test("a decision it may not suggest is no suggestion", () => {
  const odd = check(block('{"decision": "closed"}'));
  assert.equal(odd?.[2], null);
});

test("a new version of the change is not checked yet", () => {
  assert.equal(
    check(block('{"decision": "approved"}'), "done", {
      ...REVIEW,
      revision: 3,
    }),
    null,
  );
});

test("an agent that did not write the change checks it, when I have one", () => {
  assert.equal(checkerOf(["ada.pod", "ada.codex"], "ada.pod"), "ada.codex");
  assert.equal(checkerOf(["ada.pod"], "ada.pod"), "ada.pod");
  assert.equal(checkerOf([], "bob.pod"), null);
});

test("the agent is asked about a version, and told to change and decide nothing", () => {
  const asked = checkDraft(REVIEW);
  assert.match(asked, /review rv_1, version 2, in web/);
  assert.equal(reviewOf(checkKey(REVIEW)), "rv_1");
  assert.match(asked, /do not comment or decide/);
});
