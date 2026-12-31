// test/read-lifecycle.test.ts -- every (state, event) pair of reading one thing is decided, and what a
// screen holds in each state.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import {
  nextRead,
  reading,
  unread,
  type ReadNews,
  type ReadSnapshot,
} from "../src/app/read-lifecycle.ts";

const no = { refused: true } as const;

test("the reading lifecycle: every (state, event) pair is decided", () => {
  const settled = {
    succeeded: no,
    failed: no,
    not_there: no,
    reset: { to: "idle" },
  } as const;
  const pairs = expectTable(reading, {
    idle: { read: { to: "loading" }, ...settled },
    loading: {
      read: { to: "loading" },
      succeeded: { to: "ready" },
      failed: { to: "failed" },
      not_there: { to: "missing" },
      reset: { to: "idle" },
    },
    ready: { read: { to: "refreshing" }, ...settled },
    refreshing: {
      read: { to: "refreshing" },
      succeeded: { to: "ready" },
      failed: { to: "stale" },
      not_there: { to: "missing" },
      reset: { to: "idle" },
    },
    stale: { read: { to: "refreshing" }, ...settled },
    failed: { read: { to: "loading" }, ...settled },
    missing: { read: { to: "loading" }, ...settled },
  });
  assert.equal(pairs, enumerate(reading).length);
});

const after = (...news: ReadNews<string>[]): ReadSnapshot<string> =>
  news.reduce<ReadSnapshot<string>>(nextRead, unread);
const read = { type: "read" } as const;
const got = (data: string) => ({ type: "succeeded", data }) as const;
const thrown = (status?: number) =>
  ({ type: "thrown", error: { status, message: "why" } }) as const;

test("a first read that fails shows the reason; one that failed after a good one keeps what was shown", () => {
  assert.deepEqual(after(read, thrown(500)), {
    state: "failed",
    data: null,
    error: { status: 500, message: "why" },
  });
  assert.deepEqual(after(read, got("a"), read, thrown()), {
    state: "stale",
    data: "a",
    error: { status: undefined, message: "why" },
  });
  assert.deepEqual(after(read, got("a"), read), {
    state: "refreshing",
    data: "a",
    error: null,
  });
  assert.deepEqual(after(read, got("a"), read, thrown(), read, got("b")), {
    state: "ready",
    data: "b",
    error: null,
  });
});

test("not there and not theirs are final, and what was shown goes", () => {
  assert.equal(after(read, thrown(404)).state, "missing");
  assert.deepEqual(after(read, got("a"), read, thrown(403)).data, null);
});

test("an answer nobody waits for changes nothing", () => {
  assert.equal(after(got("late")), unread);
  assert.deepEqual(
    after(read, got("a"), { type: "reset" }, got("late")),
    unread,
  );
});
