import test from "node:test";
import assert from "node:assert/strict";

import {
  THREAD_LIMIT,
  maybeMore,
  olderReplies,
} from "../src/chat/thread-pages.ts";

// A board with `n` replies under root `r`, read the way the real one answers: forward from a message.
function fakeBoard(n: number) {
  const all = Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    re: "r",
    text: `r${i}`,
  }));
  const calls: { board: string; root: string; after: string; limit: number }[] =
    [];
  return {
    calls,
    all,
    thread: async (
      board: string,
      root: string,
      { after, limit }: { after: string; limit: number },
    ) => {
      calls.push({ board, root, after, limit });
      const from =
        after === root ? 0 : all.findIndex((m) => m.id === after) + 1;
      return { message: { id: root }, replies: all.slice(from, from + limit) };
    },
  };
}

test("a read is full at 500: then older replies may be waiting", () => {
  assert.equal(THREAD_LIMIT, 500);
  assert.equal(maybeMore(new Array(500).fill({})), true);
  assert.equal(maybeMore(new Array(499).fill({})), false);
  assert.equal(maybeMore(undefined), false);
});

test("the older replies are read from the root forward until a page reaches the oldest one shown", async () => {
  const api = fakeBoard(1300);
  // the newest 500 were read: m800..m1299, so the oldest shown is m800
  const r = await olderReplies(api, "team", "r", "m800");
  assert.equal(r.complete, true);
  assert.deepEqual(
    api.calls.map((c) => c.after),
    ["r", "m499"],
  );
  assert.ok(api.calls.every((c) => c.limit === 500 && c.board === "team"));
  const ids = new Set(r.replies.map((m) => m.id));
  for (let i = 0; i < 800; i += 1)
    assert.ok(ids.has(`m${i}`), `m${i} is there, with no gap`);
});

test("a thread of 520: one page reaches the oldest shown (m20) and the older twenty come back", async () => {
  const api = fakeBoard(520);
  const r = await olderReplies(api, "team", "r", "m20");
  assert.equal(api.calls.length, 1);
  assert.equal(r.complete, true);
  assert.equal(r.replies[0]?.id, "m0");
  assert.ok(r.replies.some((m) => m.id === "m20"));
});

test("a thread that ends before the oldest shown is complete, and an empty one too", async () => {
  const api = fakeBoard(30);
  assert.equal(
    (await olderReplies(api, "team", "r", "nowhere")).complete,
    true,
  );
  assert.deepEqual(
    (await olderReplies(fakeBoard(0), "team", "r", "x")).replies,
    [],
  );
});

test("a thread too long for one go says it is not complete, and the next go starts again", async () => {
  const api = fakeBoard(500 * 41);
  const r = await olderReplies(api, "team", "r", "m20499");
  // the oldest shown is 20499, which is in page 41: the 40-page cap is hit first
  assert.equal(api.calls.length, 40);
  assert.equal(r.complete, false);
  assert.equal(r.replies.length, 500 * 40);
});
