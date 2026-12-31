import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";

import {
  feed,
  move,
  refusalOf,
  type FeedState,
} from "../src/api/feed-lifecycle.ts";

const no = { refused: true } as const;
const to = <S extends FeedState>(state: S) => ({ to: state });
const refusals = {
  auth_lost: to("fatal"),
  forbidden: to("fatal"),
  gone: to("fatal"),
};
// Every event, refused: the base of each row.
const none = {
  opened: no,
  frame: no,
  quiet_timeout: no,
  connect_timeout: no,
  error: no,
  close: no,
  retry_timer: no,
  gave_up: no,
  unsupported: no,
  poll_ok: no,
  poll_probe: no,
  auth_lost: no,
  forbidden: no,
  gone: no,
};

test("every (state, event) pair of the live feed is decided", () => {
  const pairs = expectTable(feed, {
    connecting: {
      ...none,
      opened: to("streaming"),
      connect_timeout: to("reconnecting"),
      error: to("reconnecting"),
      close: to("reconnecting"),
      unsupported: to("polling"),
      ...refusals,
    },
    streaming: {
      ...none,
      frame: to("streaming"),
      quiet_timeout: to("stale"),
      close: to("connecting"),
      error: to("reconnecting"),
      ...refusals,
    },
    stale: {
      ...none,
      frame: to("streaming"),
      close: to("reconnecting"),
      error: to("reconnecting"),
      ...refusals,
    },
    reconnecting: {
      ...none,
      retry_timer: to("connecting"),
      gave_up: to("polling"),
    },
    polling: {
      ...none,
      poll_ok: to("polling"),
      error: to("polling"),
      poll_probe: to("connecting"),
      ...refusals,
    },
    fatal: none,
  });
  assert.equal(pairs, 84);
});

test("no state is a dead end but the refusal that nothing can mend", () => {
  assert.deepEqual(feed.terminalStates, ["fatal"]);
  // Polling is not forever: it probes for a stream again.
  assert.equal(move("polling", "poll_probe"), "connecting");
  // A refused event leaves the state where it was.
  assert.equal(move("fatal", "retry_timer"), "fatal");
  assert.equal(move("polling", "opened"), "polling");
});

test("an HTTP refusal is an event of its own: signed out, no access, no such board; nothing else is", () => {
  assert.deepEqual([401, 403, 404, 400, 500, 0, undefined].map(refusalOf), [
    "auth_lost",
    "forbidden",
    "gone",
    null,
    null,
    null,
    null,
  ]);
});
