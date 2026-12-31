// One run of a harness's login CLI (src/agent/login.ts `runLogin`), as one lifecycle. DATA only: runLogin
// does the writes and the effects a transition names. Table: test/login-cli-lifecycle.test.ts.
//
// What it stood on before: `prompted`, `secret`, `settle` and `done`, four variables that had to
// agree, with a `done` check after every await. Here the order is the table's: the card is shown once,
// the secret is asked for only after the card is on the board, typed once, and nothing at all happens
// after the run has ended, whichever of the many ways it ended came first.
//
//   starting     the CLI is running and its output is being read for its prompt
//   showing      the prompt was read; the sign-in card is being put on the board
//   waiting_cli  the card is shown and nothing is to be pasted (a device flow): the CLI ends when
//                the person approves
//   reading      the card is shown and the owner's paste is awaited
//   typed        the paste was typed into the CLI; the CLI ends on its own
//   finished     the run is over, whatever its outcome (the result was said once)
//
// Events: prompt_found, card_shown (ctx.needsSecret), card_failed, secret_typed (the paste was read,
// and is typed now), secret_unread (reading it failed), secret_none (the owner gave up), exited (the
// CLI ended; before a prompt that is "did not start"), and the ends that come from outside: timeout,
// stopped (the caller aborted), spawn_error, stdin_error.
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

/** Every way the run can end from outside the CLI's own course, from any state it is still in. */
const ENDS = {
  exited: { to: "finished", effects: ["end-after-prompt"] },
  timeout: { to: "finished", effects: ["end"] },
  stopped: { to: "finished", effects: ["end"] },
  spawn_error: { to: "finished", effects: ["end"] },
  stdin_error: { to: "finished", effects: ["end"] },
};

export const loginCliLifecycle = defineLifecycle({
  name: "login_cli",
  initial: "starting",
  events: [
    "prompt_found",
    "card_shown",
    "card_failed",
    "secret_typed",
    "secret_unread",
    "secret_none",
    "exited",
    "timeout",
    "stopped",
    "spawn_error",
    "stdin_error",
  ],
  states: {
    starting: {
      on: {
        prompt_found: { to: "showing" },
        ...ENDS,
        // The CLI ended before it printed a prompt: it did not start.
        exited: { to: "finished", effects: ["end-not-started"] },
      },
    },
    showing: {
      on: {
        card_shown: [
          {
            to: "reading",
            guard: (ctx?: { needsSecret?: boolean }) =>
              ctx?.needsSecret === true,
          },
          { to: "waiting_cli" },
        ],
        card_failed: { to: "finished", effects: ["end"] },
        ...ENDS,
      },
    },
    waiting_cli: { on: { ...ENDS } },
    reading: {
      on: {
        secret_typed: { to: "typed", effects: ["type-secret"] },
        secret_unread: { to: "finished", effects: ["end"] },
        secret_none: { to: "finished", effects: ["end"] },
        ...ENDS,
      },
    },
    typed: { on: { ...ENDS } },
    finished: { terminal: true },
  },
});
