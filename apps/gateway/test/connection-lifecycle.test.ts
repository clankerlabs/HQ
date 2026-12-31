// The connection lifecycle (src/connect/connection-lifecycle.ts): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "./kit.ts";
import { connectionLifecycle } from "../src/connect/connection-lifecycle.ts";

const no = { refused: "no-transition" } as const;
const enqueue = (to: string) => ({ to, effects: ["enqueue-revoke"] });

test("connection: every pair of (state, event) is decided", () => {
  const decided = expectTable(connectionLifecycle, {
    absent: {
      consent_done: { to: "connected" },
      read_needs_refresh: no,
      refresh_done: no,
      refresh_failed: no,
      disconnect: no,
      access_refused: no,
      replace: no,
      revoke_done: no,
      revoke_failed: no,
    },
    connected: {
      consent_done: no, // a second consent is a `replace`
      read_needs_refresh: { to: "refreshing" },
      refresh_done: no, // nothing was refreshing
      refresh_failed: no,
      disconnect: enqueue("revoking"),
      access_refused: enqueue("revoking"),
      replace: enqueue("connected"),
      revoke_done: no,
      revoke_failed: no,
    },
    refreshing: {
      consent_done: no,
      read_needs_refresh: no, // single flight: a second reader joins the first
      refresh_done: { to: "connected", effects: ["store-token"] },
      refresh_failed: { to: "connected" },
      disconnect: enqueue("revoking"),
      access_refused: enqueue("revoking"),
      replace: enqueue("connected"),
      revoke_done: no,
      revoke_failed: no,
    },
    revoking: {
      consent_done: no,
      read_needs_refresh: no,
      refresh_done: no,
      refresh_failed: no,
      disconnect: no, // already on its way out
      access_refused: no,
      replace: no,
      revoke_done: { to: "absent" },
      revoke_failed: { to: "revoke_failed", effects: ["retry-later"] },
    },
    revoke_failed: {
      consent_done: no,
      read_needs_refresh: no,
      refresh_done: no,
      refresh_failed: no,
      disconnect: no,
      access_refused: no,
      replace: no,
      revoke_done: { to: "absent" },
      revoke_failed: { to: "revoke_failed", effects: ["retry-later"] },
    },
  });
  assert.equal(decided, 45);
});

test("connection: every state has a way out (the kit refuses a stuck one at definition)", () => {
  assert.deepEqual(connectionLifecycle.terminalStates, []);
  assert.equal(connectionLifecycle.initial, "absent");
});
