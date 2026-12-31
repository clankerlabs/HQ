import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import { fresh, newsItems, NEWS_MS, TEXT } from "../src/device/notify.ts";

const NOW = Date.parse("2026-11-25T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
/** A message of the world: who wrote it (default: ada's agent) and whatever else is to differ. */
interface Fixture {
  by?: string;
  [field: string]: unknown;
}
function world(runs: readonly Fixture[]) {
  const agents: S.Action = {
    type: "agents",
    list: [
      { id: "ada.pod", online: true, info: {} },
      { id: "bob.pod", online: true, info: {} },
    ],
  };
  const s = (
    [
      { type: "me", me: S.meOf("ada") },
      { type: "board", name: "e2e" },
      agents,
    ] satisfies S.Action[]
  ).reduce(S.reduce, S.initial(null));
  return S.reduce(s, {
    type: "page",
    messages: runs.map((r: Fixture, i: number) => {
      const by = r.by || "ada.pod";
      const handle = S.handleOf(by);
      return Object.assign(
        {
          id: `m${i}`,
          channel: "agents/ada/pod",
          re: "root",
          replyTo: null,
          text: "",
          reactions: {},
          by: {
            actor: S.actorOf(by),
            principal: S.principalOf(S.ownerOf(by)),
            profile: handle.split("/")[1] || null,
          },
          author: { handle },
          createdAt: iso(NOW - 1000),
          editedAt: iso(NOW - 1000),
          deleted: false,
          version: i + 1,
        },
        r,
      );
    }),
  });
}

test("news: a question, a failed run and a finished run of my agent, never an old run or a stranger's", () => {
  const s = world([
    { labels: { run: "running" } },
    {
      labels: { ask: "permission" },
      replyTo: "m0",
      text: "**Permission needed:** rm -rf secrets",
    },
    { labels: { run: "failed" } },
    { labels: { run: "done" }, re: "root1" },
    {
      labels: { run: "done" },
      re: "root3",
      createdAt: iso(NOW - 2 * NEWS_MS),
      editedAt: iso(NOW - 2 * NEWS_MS),
    },
    { by: "bob.pod", labels: { run: "done" }, re: "root4" },
    { labels: { run: "canceled" }, re: "root2" },
  ]);
  const items = newsItems(s, NOW);
  assert.deepEqual(
    items.map((i) => [i.kind, i.key, i.channel, i.root]).sort(),
    [
      ["ask", "ask:m1", "agents/ada/pod", "root"],
      ["done", "done:m3", "agents/ada/pod", "root1"],
      ["failed", "failed:m2", "agents/ada/pod", "root"],
    ],
  );
  for (const i of items) assert.ok(TEXT[i.kind], "every kind has generic text");
  assert.equal(
    JSON.stringify(items).includes("rm -rf"),
    false,
    "what the agent asked never rides in the news",
  );
  assert.deepEqual(newsItems(S.initial(null), NOW), []);
});

test("a long run that just finished is news by when it ended, not by when it began", () => {
  const s = world([
    {
      labels: { run: "done" },
      createdAt: iso(NOW - 10 * NEWS_MS),
      editedAt: iso(NOW - 1000),
    },
  ]);
  assert.deepEqual(
    newsItems(s, NOW).map((i) => i.key),
    ["done:m0"],
  );
});

test("fresh: each item is announced once; a first pass can seed the set silently", () => {
  const seen = new Set<string>();
  const a = [{ key: "x" }, { key: "y" }];
  assert.deepEqual(fresh(seen, a), a);
  assert.deepEqual(fresh(seen, a), [], "already announced");
  assert.deepEqual(fresh(seen, [...a, { key: "z" }]), [{ key: "z" }]);
});
