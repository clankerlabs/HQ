// test/session-lifecycle.test.ts -- every (state, event) pair of the session is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate, transition } from "@clankerlabs/common/core/lifecycle";
import {
  session,
  type SessionContext,
} from "../src/session/session-lifecycle.ts";

const no = { refused: true } as const;

test("the session lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(session, {
    unknown: {
      checked_ok: { to: "signed_in" },
      unauthorized: { to: "signed_out" },
      unreachable: { to: "failed" },
      denied: { to: "failed" },
      sign_out: no, // nothing to sign out of yet
      logout_done: no,
      logout_failed: no,
      retry: no,
    },
    signed_in: {
      checked_ok: { to: "signed_in" },
      unauthorized: { to: "expired" }, // learned in seconds, and the screen is kept
      unreachable: { to: "signed_in" }, // offline is no verdict
      denied: { to: "failed" },
      sign_out: { to: "signing_out", effects: ["clear-cookie"] },
      logout_done: no,
      logout_failed: no,
      retry: no,
    },
    expired: {
      checked_ok: { to: "signed_in" }, // signed in again, in another tab
      unauthorized: { to: "expired" },
      unreachable: { to: "expired" },
      denied: { to: "failed" },
      sign_out: { to: "signing_out", effects: ["clear-cookie"] },
      logout_done: no,
      logout_failed: no,
      retry: no,
    },
    signing_out: {
      checked_ok: no, // an answer that was in flight is not trusted while signing out
      unauthorized: no, // the 401 of the very token being cleared
      unreachable: no,
      denied: no,
      sign_out: no, // once
      logout_done: { to: "signed_out", effects: ["go-to-sign-in"] },
      logout_failed: [
        { to: "expired", effects: ["say-offline"], ctx: { was: "expired" } },
        {
          to: "signed_in",
          effects: ["say-offline"],
          ctx: { was: "signed_in" },
        },
      ],
      retry: no,
    },
    signed_out: {
      checked_ok: { to: "signed_in" },
      unauthorized: { to: "signed_out" },
      unreachable: { to: "signed_out" },
      denied: no,
      sign_out: no,
      logout_done: no,
      logout_failed: no,
      retry: no,
    },
    failed: {
      checked_ok: { to: "signed_in" },
      unauthorized: { to: "signed_out" },
      unreachable: { to: "failed" },
      denied: { to: "failed" },
      sign_out: { to: "signing_out", effects: ["clear-cookie"] },
      logout_done: no,
      logout_failed: no,
      retry: { to: "unknown" },
    },
  });
  assert.equal(pairs, enumerate(session).length);
});

test("a signing-out that cannot clear the cookie puts the person back where they were", () => {
  const landing = (ctx?: SessionContext) => {
    const r = transition(session, "signing_out", "logout_failed", ctx);
    assert.ok(r.ok);
    return r.state;
  };
  assert.equal(landing({ was: "expired" }), "expired");
  assert.equal(landing({ was: "signed_in" }), "signed_in");
  assert.equal(landing(), "signed_in", "no context: the live session");
});
