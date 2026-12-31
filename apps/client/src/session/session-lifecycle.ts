// src/session/session-lifecycle.ts -- who is signed in, and for how long that is true, as ONE lifecycle.
//
//   unknown      the first answer is not in (the page just opened)
//   signed_in    the session is live as far as the last answer says
//   expired      it WAS live and the server says it no longer is: the app stays on screen with
//                what was typed, offers "Sign in again", and signs in with a fresh page only
//                when the person says so (nothing is wiped by learning it)
//   signing_out  the person asked to sign out; the server's cookie clear is awaited
//   signed_out   no session: the sign-in screen (terminal for the page: it navigates)
//   failed       the first answer could not be had (the server is down, or refused the person)
//
// Events are what the app learns: `checked_ok` (who-am-I answered), `unauthorized` (any call
// came back 401, or who-am-I did), `unreachable` (an answer that is no verdict: offline, a
// 5xx), `denied` (signed in but not allowed). A re-check that cannot reach the server is not
// an expiry. Signing out lives in `signing_out` until the cookie is known to be cleared; if it
// cannot be (offline), the person is told and stays where they were (`was` in the context says
// whether that was `expired`). The controller is src/session/session-control.ts; the table is decided
// in session-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/** What the guard reads: where a sign-out started from. */
export interface SessionContext {
  readonly was?: string;
}

export const session = defineLifecycle({
  name: "session",
  initial: "unknown",
  events: [
    "checked_ok",
    "unauthorized",
    "unreachable",
    "denied",
    "sign_out",
    "logout_done",
    "logout_failed",
    "retry",
  ],
  states: {
    unknown: {
      on: {
        checked_ok: { to: "signed_in" },
        unauthorized: { to: "signed_out" },
        unreachable: { to: "failed" },
        denied: { to: "failed" },
      },
    },
    signed_in: {
      on: {
        checked_ok: { to: "signed_in" },
        unauthorized: { to: "expired" },
        unreachable: { to: "signed_in" },
        denied: { to: "failed" },
        sign_out: { to: "signing_out", effects: ["clear-cookie"] },
      },
    },
    expired: {
      on: {
        checked_ok: { to: "signed_in" },
        unauthorized: { to: "expired" },
        unreachable: { to: "expired" },
        denied: { to: "failed" },
        sign_out: { to: "signing_out", effects: ["clear-cookie"] },
      },
    },
    signing_out: {
      on: {
        logout_done: { to: "signed_out", effects: ["go-to-sign-in"] },
        logout_failed: [
          {
            to: "expired",
            guard: (ctx?: SessionContext) => !!ctx && ctx.was === "expired",
            effects: ["say-offline"],
          },
          { to: "signed_in", effects: ["say-offline"] },
        ],
      },
    },
    signed_out: {
      on: {
        checked_ok: { to: "signed_in" },
        unauthorized: { to: "signed_out" },
        unreachable: { to: "signed_out" },
      },
    },
    failed: {
      on: {
        checked_ok: { to: "signed_in" },
        unauthorized: { to: "signed_out" },
        unreachable: { to: "failed" },
        denied: { to: "failed" },
        sign_out: { to: "signing_out", effects: ["clear-cookie"] },
        retry: { to: "unknown" },
      },
    },
  },
});

export type SessionState = (typeof session.stateNames)[number];
