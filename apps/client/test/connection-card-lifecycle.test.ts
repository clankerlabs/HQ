// test/connection-card-lifecycle.test.ts -- every (state, event) pair of a service's card is
// decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import {
  connectionCard,
  readEvent,
} from "../src/connectors/connection-card-lifecycle.ts";

const no = { refused: true } as const;
const go = { to: "connecting", effects: ["leave-for-service"] };

test("the connection card lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(connectionCard, {
    idle: {
      connect_press: go,
      page_shown: no,
      read_connected: { to: "connected" },
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "error" },
      disconnect_press: no,
      disconnect_done: no,
      disconnect_failed: no,
    },
    connecting: {
      connect_press: no, // no double flow
      page_shown: { to: "idle" }, // the back button restores the page as it was left
      read_connected: { to: "connected" },
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "error" },
      disconnect_press: no,
      disconnect_done: no,
      disconnect_failed: no,
    },
    connected: {
      connect_press: go, // Finish connecting: the approval still missing
      page_shown: no,
      read_connected: { to: "connected" },
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "connected" }, // not knowing is not a disconnection
      disconnect_press: { to: "disconnecting", effects: ["send-disconnect"] },
      disconnect_done: no,
      disconnect_failed: no,
    },
    disconnecting: {
      connect_press: no,
      page_shown: no,
      read_connected: { to: "connected" }, // the read is believed: still connected
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "error" },
      disconnect_press: no, // one request
      disconnect_done: { to: "disconnecting", effects: ["read-again"] }, // until a read confirms it
      disconnect_failed: { to: "connected", effects: ["say-failed"] },
    },
    refused: {
      connect_press: no, // no Connect to walk to
      page_shown: no,
      read_connected: { to: "connected" },
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "refused" },
      disconnect_press: no,
      disconnect_done: no,
      disconnect_failed: no,
    },
    error: {
      connect_press: go,
      page_shown: no,
      read_connected: { to: "connected" },
      read_unconnected: { to: "idle" },
      read_refused: { to: "refused" },
      read_failed: { to: "error" },
      disconnect_press: no,
      disconnect_done: no,
      disconnect_failed: no,
    },
  });
  assert.equal(pairs, enumerate(connectionCard).length);
});

test("a read of a card is one of three events, or a failure when there is no card", () => {
  assert.equal(readEvent({ refused: true, some: false }), "read_refused");
  assert.equal(readEvent({ refused: false, some: true }), "read_connected");
  assert.equal(readEvent({ refused: false, some: false }), "read_unconnected");
  assert.equal(readEvent(null), "read_failed");
});
