// The one exchange of the redirect sign-in: Better Auth's short session (seconds old, made by the
// GitHub callback) is turned into a gateway token by `POST /auth/session`, ONCE.
//
//   pending   the session row exists
//   claimed   one request took it (the row is deleted by that same statement) and is minting
//   spent     the exchange is over, whatever its outcome: a session never buys a second token
//
// The claim is `DELETE FROM session WHERE id = ? RETURNING id`, run before the request awaits
// anything else, so of any number of requests presenting the same session exactly one gets the
// row back and the rest find it spent. (Before, each request read the session, awaited GitHub
// and the mint, and only then deleted it: all of them minted.) The table test is
// test/web-session-lifecycle.test.mjs; the exchange is `WebSignIn` (src/auth/web-sign-in.ts).
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const webSessionLifecycle = defineLifecycle({
  name: "web_session",
  initial: "pending",
  events: ["claim", "mint_done", "mint_failed"],
  states: {
    pending: {
      on: { claim: { to: "claimed", effects: ["delete-session"] } },
    },
    claimed: {
      on: {
        mint_done: { to: "spent", effects: ["blank-github-token"] },
        mint_failed: { to: "spent", effects: ["blank-github-token"] },
      },
    },
    spent: { terminal: true },
  },
});
