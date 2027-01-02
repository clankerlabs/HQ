// test/agent-check.test.ts -- my agent's check of a change, read off the board: where it stands, what it says and suggests.
import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import { momentOf, posted } from "./messages.ts";
import type { ChatState } from "../src/chat/chat-store.ts";
import {
  checkDraft,
  checkerOf,
  checkKey,
  checkOf,
  reviewOf,
} from "../src/review/agent-check.ts";

const REVIEW = { id: "rv_1", repo: "web", revision: 2, head: "abc" };
const check = (answer: string, run = "done", review = REVIEW) => {
  const s: ChatState = S.reduce(
    { ...S.initial(null), me: S.meOf("ada") },
    {
      type: "thread",
      message: posted(1, "ada", {
        labels: { [S.CHECK_OF]: checkKey(REVIEW) },
      }),
      replies: [
        posted(2, "ada.pod", {
          re: "1",
          text: answer,
          labels: { run, "run.of": "1" },
        }),
      ],
    },
  );
  const c = checkOf(s, review, momentOf(3));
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
