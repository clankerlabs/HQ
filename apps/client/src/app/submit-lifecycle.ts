// src/app/submit-lifecycle.ts -- one thing a person sends (a form, an answer, a button that calls the
// board), as ONE lifecycle: whether it is on its way, and why it was refused.
//
//   idle     nothing sent: the button is ready
//   sending  on its way: the button is busy, a second press is refused (one press, one request)
//   failed   it did not go: what was typed is still there, the reason is shown, pressing again tries again
//   done     it went. A form closes; a button that may be pressed once (an answer, Stop) stays off;
//            a form that stays on screen (add a person) may send the next one
//
// The hook is src/app/use-submit.ts; the table is decided in submit-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const submission = defineLifecycle({
  name: "submission",
  initial: "idle",
  events: ["submit", "succeeded", "refused", "edited"],
  states: {
    idle: { on: { submit: { to: "sending" }, edited: { to: "idle" } } },
    sending: {
      on: {
        succeeded: { to: "done" },
        refused: { to: "failed", effects: ["show-error"] },
      },
    },
    failed: { on: { submit: { to: "sending" }, edited: { to: "idle" } } },
    done: { on: { submit: { to: "sending" }, edited: { to: "idle" } } },
  },
});

export type SubmissionState = (typeof submission.stateNames)[number];
