import test from "node:test";
import assert from "node:assert/strict";

import {
  attentionDraft,
  quote,
  replyDraft,
  threadDraft,
} from "../src/chat/ask.ts";

test("a quote is one collapsed, capped, marked line", () => {
  assert.equal(quote("a\n\n  b   c"), "> a b c");
  const long = quote("x".repeat(1000));
  assert.equal(long.length, 2 + 400);
  assert.ok(long.endsWith("…"));
});

test("an attention draft quotes the row; a repository that is behind carries the request", () => {
  const behind = attentionDraft({
    kind: "behind",
    repo: "api",
    title: "api is out of date for Your Codex",
    detail: "It is 4 changes behind the shared copy.",
  });
  assert.match(
    behind,
    /^About this on my Agents screen:\n> api is out of date for Your Codex It is 4 changes behind the shared copy\.\n\nPlease bring api up to date/,
  );
  const failed = attentionDraft({
    kind: "failed",
    title: "Your Codex couldn't finish in #api",
    detail: "Reason: boom",
  });
  assert.ok(
    failed.endsWith("\n\n"),
    "a failed run asks nothing for the person",
  );
});

test("a draft about a teammate's conversation names the thread, so that my own agent can read it", () => {
  assert.equal(
    threadDraft("17", "Where is the\nlogin code?", "ada"),
    "About ada’s conversation “Where is the login code?” (thread 17 on the board):\n\n",
  );
  assert.match(threadDraft("17", "x", null), /^About the conversation “x”/);
});

test("a draft of my reply asks for the words alone, and tags no agent by quoting one", () => {
  const text = replyDraft("9", "@ada is it safe? @ada/pod-codex look", "bob");
  assert.match(
    text,
    /^Reply to bob: “is it safe\? ada\/pod-codex look”\n\nRead thread 9 on the board and draft my reply: /,
  );
  assert.match(text, /Do not post it/);
});
