// test/review-finish-lifecycle.test.ts -- every (state, event) pair of finishing a review is decided, and the
// run of its steps: the order, what is skipped, and going on from the step that failed.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import {
  createFinish,
  finishing,
  planned,
  type FinishCalls,
  type FinishPlan,
  type FinishState,
} from "../src/review/review-finish-lifecycle.ts";
import type { ReviewComment } from "../src/review/review-shape.ts";

const no = { refused: true } as const;

test("the finish lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(finishing, {
    choosing: {
      post: { to: "posting" },
      decide: { to: "deciding" },
      send: { to: "sending" },
      finish: no,
      fail: no,
    },
    posting: {
      post: no,
      decide: { to: "deciding" },
      send: { to: "sending" },
      finish: { to: "done" },
      fail: { to: "failed" },
    },
    deciding: {
      post: no,
      decide: no,
      send: { to: "sending" },
      finish: { to: "done" },
      fail: { to: "failed" },
    },
    sending: {
      post: no,
      decide: no,
      send: no,
      finish: { to: "done" },
      fail: { to: "failed" },
    },
    failed: {
      post: { to: "posting" },
      decide: { to: "deciding" },
      send: { to: "sending" },
      finish: no,
      fail: no,
    },
    done: { post: no, decide: no, send: no, finish: no, fail: no },
  });
  assert.equal(pairs, enumerate(finishing).length);
});

const DRAFT = {
  revision: 1,
  path: "a.js",
  side: "new",
  line: 3,
  body: "why?",
} as const;
const comment = (
  id: number,
  over: Partial<ReviewComment> = {},
): ReviewComment => ({
  ...DRAFT,
  id,
  author: "ada",
  resolved: false,
  sent_at: null,
  created_at: 1,
  ...over,
});
const PLAN: FinishPlan = {
  drafts: [DRAFT],
  decision: "changes_requested",
  note: "Shorter.",
  toAgent: true,
  send: [7],
};

function flow(
  fail: Partial<Record<"post" | "decide" | "send", number>> = {},
  there: ReviewComment[] = [],
) {
  const said: string[] = [];
  const states: FinishState[] = [];
  const left = { ...fail };
  const go = (what: "post" | "decide" | "send", line: string) => {
    said.push(line);
    if (left[what]) {
      left[what] -= 1;
      throw new Error(`${what} failed`);
    }
  };
  const calls: FinishCalls = {
    comments: async () => there,
    post: async (drafts) => (
      go("post", `post ${drafts.length}`),
      drafts.map((d, i) => comment(20 + i, d))
    ),
    posted: () => void said.push("drafts gone"),
    decide: async (s, note) => go("decide", `decide ${s} ${note ?? "-"}`),
    send: async (ids) => go("send", `send ${ids.join(",")}`),
  };
  return {
    said,
    states,
    finish: createFinish({
      me: "ada",
      calls,
      onChange: (s) => states.push(s.state),
    }),
  };
}

test("one press posts the drafts, decides, then sends the agent the comments picked and the ones just posted", async () => {
  const f = flow();
  assert.equal(await f.finish.start(PLAN), true);
  assert.deepEqual(f.said, [
    "post 1",
    "drafts gone",
    "decide changes_requested Shorter.",
    "send 7,20",
  ]);
  assert.deepEqual(f.states, ["posting", "deciding", "sending", "done"]);
});

test("a step with nothing to do is left out, and a press with nothing at all does nothing", async () => {
  const approve = flow();
  await approve.finish.start({
    drafts: [],
    decision: "approved",
    note: null,
    toAgent: false,
    send: [7],
  });
  assert.deepEqual(approve.said, ["decide approved -"]);
  const said = flow();
  await said.finish.start({ ...PLAN, drafts: [], send: [] });
  assert.deepEqual(
    said.said,
    ["decide changes_requested Shorter.", "send "],
    "words alone are sent to the agent too",
  );
  const only = flow();
  await only.finish.start({
    drafts: [],
    decision: null,
    note: null,
    toAgent: true,
    send: [7],
  });
  assert.deepEqual(only.said, ["send 7"]);
  const none = {
    drafts: [],
    decision: null,
    note: null,
    toAgent: true,
    send: [],
  };
  assert.equal(planned(none), false);
  const nothing = flow();
  assert.equal(await nothing.finish.start(none), false);
  assert.equal(nothing.finish.snapshot().state, "choosing");
});

test("a step that fails keeps what went before it; Try again goes on from that step", async () => {
  const f = flow({ send: 1 });
  assert.equal(await f.finish.start(PLAN), false);
  assert.equal(f.finish.snapshot().state, "failed");
  assert.match(String(f.finish.snapshot().error), /send failed/);
  assert.equal(await f.finish.retry(), true);
  assert.deepEqual(f.said, [
    "post 1",
    "drafts gone",
    "decide changes_requested Shorter.",
    "send 7,20",
    "send 7,20",
  ]);
});

test("a post whose answer was lost is not posted twice: what landed is found and sent on", async () => {
  const f = flow({ post: 1 }, [comment(31), comment(32, { author: "bob" })]);
  await f.finish.start(PLAN);
  assert.equal(await f.finish.retry(), true);
  assert.deepEqual(f.said, [
    "post 1",
    "drafts gone",
    "decide changes_requested Shorter.",
    "send 7,31",
  ]);
});

test("a second press while one is under way is refused", async () => {
  const f = flow();
  const first = f.finish.start(PLAN);
  assert.equal(await f.finish.start(PLAN), false);
  assert.equal(await first, true);
});
