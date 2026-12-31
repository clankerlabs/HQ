// src/app/read-lifecycle.ts -- one thing a screen reads (the reviews, the history, a channel's readers), as
// ONE lifecycle: its data, whether it is on its way, and why it is not there.
//
//   idle        nothing asked yet (what it reads is not known)
//   loading     the first read is out: nothing to show
//   ready       what is shown is what was last read
//   refreshing  shown, and being read again (news arrived, or Try again)
//   stale       shown, but the last read failed: the screen keeps it and says so
//   failed      the first read failed: the reason, and Try again
//   missing     it is not there, or not theirs to read: final until read again
//
// `nextRead` moves a snapshot; the hook is src/app/use-read.ts; the table is decided in read-lifecycle.test.ts.

import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

import { openFailure } from "./open-state.ts";

export const reading = defineLifecycle({
  name: "reading",
  initial: "idle",
  events: ["read", "succeeded", "failed", "not_there", "reset"],
  states: {
    idle: { on: { read: { to: "loading" }, reset: { to: "idle" } } },
    loading: {
      on: {
        read: { to: "loading" },
        succeeded: { to: "ready" },
        failed: { to: "failed" },
        not_there: { to: "missing" },
        reset: { to: "idle" },
      },
    },
    ready: { on: { read: { to: "refreshing" }, reset: { to: "idle" } } },
    refreshing: {
      on: {
        read: { to: "refreshing" },
        succeeded: { to: "ready" },
        failed: { to: "stale" },
        not_there: { to: "missing" },
        reset: { to: "idle" },
      },
    },
    stale: { on: { read: { to: "refreshing" }, reset: { to: "idle" } } },
    failed: { on: { read: { to: "loading" }, reset: { to: "idle" } } },
    missing: { on: { read: { to: "loading" }, reset: { to: "idle" } } },
  },
});

type ReadState = (typeof reading.stateNames)[number];

/** What a screen draws: `data` is there in ready, refreshing and stale, and in no other state. */
export interface ReadSnapshot<T> {
  readonly state: ReadState;
  readonly data: T | null;
  readonly error: unknown;
}

export type ReadNews<T> =
  | { type: "read" }
  | { type: "reset" }
  | { type: "succeeded"; data: T }
  | { type: "thrown"; error: unknown };

export const unread: ReadSnapshot<never> = {
  state: "idle",
  data: null,
  error: null,
};

/** The snapshot after `news`; one the lifecycle refuses (an answer nobody waits for) changes nothing. */
export function nextRead<T>(
  s: ReadSnapshot<T>,
  news: ReadNews<T>,
): ReadSnapshot<T> {
  const event =
    news.type === "thrown"
      ? openFailure(news.error) === "missing"
        ? "not_there"
        : "failed"
      : news.type;
  const r = transition(reading, s.state, event);
  if (!r.ok) return s;
  if (news.type === "succeeded")
    return { state: r.state, data: news.data, error: null };
  if (news.type === "thrown")
    return {
      state: r.state,
      data: r.state === "stale" ? s.data : null,
      error: news.error,
    };
  if (news.type === "reset") return unread;
  return { state: r.state, data: s.data, error: null };
}
