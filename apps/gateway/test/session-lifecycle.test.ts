// The MCP session lifecycle (packages/coordinator/src/mcp/session-lifecycle.ts): every (state, event) pair
// decided, and what an unreadable line may be answered with in each state.
import test from "node:test";
import assert from "node:assert/strict";
import {
  sessionLifecycle,
  canAnswerUnread,
} from "@clankerlabs/coordinator/mcp/session-lifecycle";
import { expectTable, to } from "./kit.ts";

const no = { refused: "no-transition" } as const;

test("mcp session: every pair of (state, event) is decided", () => {
  const decided = expectTable(sessionLifecycle, {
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
  assert.deepEqual(sessionLifecycle.terminalStates, ["closed"]);
});

test("mcp session: an unreadable line is answered without an id only where the client is known to read that", () => {
  const since = "2025-11-25";
  assert.equal(canAnswerUnread({ state: "fresh", revision: "" }, since), false);
  assert.equal(
    canAnswerUnread({ state: "per_request", revision: "" }, since),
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
