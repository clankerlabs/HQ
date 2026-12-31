// src/chat/delete-lifecycle.ts -- deleting a message of mine as ONE lifecycle.
//
//   idle      nothing asked
//   asking    "Delete this message?" is on screen, asked ONCE (a second tap on Delete does not
//             ask again)
//   deleting  the delete is on its way: the button is busy and a second tap is not a second
//             request
//   gone      deleted (terminal)
//
// A failed delete goes back to `idle` (the message is still there; a word said why). The
// dialog is src/chat/delete-message.tsx; the table is decided in delete-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const deletion = defineLifecycle({
  name: "delete",
  initial: "idle",
  events: ["ask", "cancel", "confirm", "deleted", "failed"],
  states: {
    idle: {
      on: {
        ask: { to: "asking" },
      },
    },
    asking: {
      on: {
        cancel: { to: "idle" },
        confirm: { to: "deleting", effects: ["send-delete"] },
      },
    },
    deleting: {
      on: {
        deleted: { to: "gone" },
        failed: { to: "idle", effects: ["say-failed"] },
      },
    },
    gone: { terminal: true },
  },
});
