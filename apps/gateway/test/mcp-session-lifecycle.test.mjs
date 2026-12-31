// The MCP session lifecycle (packages/coordinator/src/mcp-session-lifecycle.mjs): every (state, event) pair
// decided, and what an unreadable line may be answered with in each state.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SESSION,
  canAnswerUnread,
} from "@clankerlabs/coordinator/mcp-session-lifecycle";
import { expectTable } from "./kit.mjs";

const no = { refused: "no-transition" };
const to = (state, effects) =>
  effects ? { to: state, effects } : { to: state };

test("mcp session: every pair of (state, event) is decided", () => {
  const decided = expectTable(SESSION, {
    fresh: {
      initialize: to("agreed", ["agree-revision"]),
      per_request: to("per_request"),
      initialized: no,
      close: to("closed"),
    }, // initialized with no handshake is no handshake
    per_request: {
      initialize: to("agreed", ["agree-revision"]),
      per_request: to("per_request"),
      initialized: no,
      close: to("closed"),
    },
    agreed: {
      initialize: to("agreed", ["agree-revision"]),
      per_request: to("agreed"),
      initialized: to("ready", ["follow"]),
      close: to("closed"),
    },
    ready: {
      initialize: to("ready", ["agree-revision"]),
      per_request: to("ready"),
      initialized: to("ready"),
      close: to("closed", ["stop-follower"]),
    }, // the follower starts once and stops with the session
    closed: { initialize: no, per_request: no, initialized: no, close: no },
  });
  assert.equal(decided, 20);
  assert.deepEqual(SESSION.terminalStates, ["closed"]);
});

test("mcp session: an unreadable line is answered without an id only where the client is known to read that", () => {
  const since = "2025-11-25";
  assert.equal(
    canAnswerUnread({ state: "fresh", revision: null }, since),
    false,
  );
  assert.equal(
    canAnswerUnread({ state: "per_request", revision: null }, since),
    true,
  );
  // An agreed revision decides by its own number, whatever per-request call came before or after.
  assert.equal(
    canAnswerUnread({ state: "agreed", revision: "2025-06-18" }, since),
    false,
  );
  assert.equal(
    canAnswerUnread({ state: "agreed", revision: "2025-11-25" }, since),
    true,
  );
  assert.equal(
    canAnswerUnread({ state: "ready", revision: "2025-06-18" }, since),
    false,
  );
  assert.equal(
    canAnswerUnread({ state: "ready", revision: "2025-11-25" }, since),
    true,
  );
});
