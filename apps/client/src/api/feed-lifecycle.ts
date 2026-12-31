// src/api/feed-lifecycle.ts -- the board's live feed as ONE transport lifecycle.
// src/api/board-feed.ts drives it; this file is the table. Every state has a way out, and every wait has
// a timeout: a stream that never answers its headers, one that goes quiet, a long poll that never
// returns, and a poll that never tries a stream again were each a tab that stayed dead or on the
// slow path for good.
//
//   connecting    a stream is being opened (its request has a connect timeout)
//   streaming     frames are arriving; the board closes a stream itself every few minutes, which is
//                 `close` and a new stream at once from the cursor
//   stale         nothing heard for longer than the board's ping interval: the stream is dropped
//   reconnecting  waiting to try again (backoff); too many tries that never opened give way to polling
//   polling       the same feed read by long poll; every few minutes it tries a stream again
//   fatal         a refusal nothing can mend: signed out (401), no access (403), no such board (404).
//                 `fatal` carries its reason in the status the driver reports, never in the state.
//
// Events: opened (the first frame), frame, quiet_timeout, connect_timeout, error (a failure that
// retrying may mend), close (the stream ended), retry_timer, gave_up (no stream ever opens),
// unsupported (the answer cannot be read as a stream), poll_ok, poll_probe, auth_lost (401),
// forbidden (403), gone (404).

import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

export type FeedState =
  | "connecting"
  | "streaming"
  | "stale"
  | "reconnecting"
  | "polling"
  | "fatal";
export type FeedEvent =
  | "opened"
  | "frame"
  | "quiet_timeout"
  | "connect_timeout"
  | "error"
  | "close"
  | "retry_timer"
  | "gave_up"
  | "unsupported"
  | "poll_ok"
  | "poll_probe"
  | "auth_lost"
  | "forbidden"
  | "gone";
/** The events an HTTP refusal turns into. */
export type RefusalEvent = "auth_lost" | "forbidden" | "gone";

const REFUSALS = {
  auth_lost: { to: "fatal" },
  forbidden: { to: "fatal" },
  gone: { to: "fatal" },
} as const satisfies {
  readonly [e in RefusalEvent]: { readonly to: FeedState };
};

export const feed = defineLifecycle<FeedState, FeedEvent>({
  name: "feed",
  initial: "connecting",
  events: [
    "opened",
    "frame",
    "quiet_timeout",
    "connect_timeout",
    "error",
    "close",
    "retry_timer",
    "gave_up",
    "unsupported",
    "poll_ok",
    "poll_probe",
    "auth_lost",
    "forbidden",
    "gone",
  ],
  states: {
    connecting: {
      on: {
        opened: { to: "streaming" },
        connect_timeout: { to: "reconnecting" },
        error: { to: "reconnecting" },
        close: { to: "reconnecting" },
        unsupported: { to: "polling" },
        ...REFUSALS,
      },
    },
    streaming: {
      on: {
        frame: { to: "streaming" },
        quiet_timeout: { to: "stale" },
        close: { to: "connecting" },
        error: { to: "reconnecting" },
        ...REFUSALS,
      },
    },
    stale: {
      on: {
        frame: { to: "streaming" },
        close: { to: "reconnecting" },
        error: { to: "reconnecting" },
        ...REFUSALS,
      },
    },
    reconnecting: {
      on: {
        retry_timer: { to: "connecting" },
        gave_up: { to: "polling" },
      },
    },
    polling: {
      on: {
        poll_ok: { to: "polling" },
        error: { to: "polling" },
        poll_probe: { to: "connecting" },
        ...REFUSALS,
      },
    },
    fatal: { terminal: true },
  },
});

/** The state after an event, or the same state when the lifecycle refuses it (an event that cannot matter there). */
export function move(state: FeedState, event: FeedEvent): FeedState {
  const r = transition(feed, state, event);
  return r.ok ? r.state : state;
}

/** The refusal event of an HTTP status, or null: 401 signs out, 403 is no access, 404 no such board. */
export function refusalOf(
  status: number | null | undefined,
): RefusalEvent | null {
  return status === 401
    ? "auth_lost"
    : status === 403
      ? "forbidden"
      : status === 404
        ? "gone"
        : null;
}
