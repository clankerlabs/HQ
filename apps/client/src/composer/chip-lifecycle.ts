// src/composer/chip-lifecycle.ts -- a file on its way into a message (the composer's chip) as ONE lifecycle.
//
//   uploading  the bytes are going to the board
//   ready      uploaded: the message may carry it (its attachment is on the chip)
//   failed     the upload did not land: the chip stays, says so, and BLOCKS the send until
//              it is retried or removed -- a failed file is never dropped silently
//   removed    taken off by the person, or spent by the send (terminal: a late answer for a
//              removed chip is refused, so it cannot come back)
//
// The store around it is src/composer/chips.ts; the table is decided in chip-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export type ChipState = "uploading" | "ready" | "failed" | "removed";
export type ChipEvent = "uploaded" | "failed" | "retry" | "remove";

export const chip = defineLifecycle<ChipState, ChipEvent>({
  name: "chip",
  initial: "uploading",
  events: ["uploaded", "failed", "retry", "remove"],
  states: {
    uploading: {
      on: {
        uploaded: { to: "ready" },
        failed: { to: "failed" },
        remove: { to: "removed", effects: ["revoke-preview"] },
      },
    },
    ready: {
      on: {
        remove: { to: "removed", effects: ["revoke-preview"] },
      },
    },
    failed: {
      on: {
        retry: { to: "uploading", effects: ["upload"] },
        remove: { to: "removed", effects: ["revoke-preview"] },
      },
    },
    removed: { terminal: true },
  },
});
