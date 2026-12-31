// The login CLI's lifecycle (packages/coordinator/src/login-cli-lifecycle.mjs): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { LOGIN_CLI } from "@clankerlabs/coordinator/login-cli-lifecycle";
import { expectTable } from "./kit.mjs";

const no = { refused: "no-transition" };
const to = (state, effects) =>
  effects ? { to: state, effects } : { to: state };
const end = to("finished", ["end"]);
/** The ends that come from outside the CLI's own course. Every state that is not over takes them. */
const outside = {
  exited: to("finished", ["end-after-prompt"]),
  timeout: end,
  stopped: end,
  spawn_error: end,
  stdin_error: end,
};
/** What a state that is not over refuses: the CLI's own moves it is not at. */
const row = (moves) => ({
  prompt_found: no,
  card_shown: no,
  card_failed: no,
  secret_typed: no,
  secret_unread: no,
  secret_none: no,
  ...moves,
});

test("login cli: every pair of (state, event) is decided", () => {
  const decided = expectTable(LOGIN_CLI, {
    starting: row({
      ...outside,
      prompt_found: to("showing"),
      exited: to("finished", ["end-not-started"]),
    }), // exiting before a prompt is "did not start"
    showing: row({
      ...outside,
      card_shown: [
        { to: "reading", ctx: { needsSecret: true } },
        { to: "waiting_cli", ctx: { needsSecret: false } },
      ],
      card_failed: end,
    }),
    waiting_cli: row({ ...outside }), // a device flow: only the CLI's own end, or an end from outside
    reading: row({
      ...outside,
      secret_typed: to("typed", ["type-secret"]),
      secret_unread: end,
      secret_none: end,
    }),
    typed: row({ ...outside }),
    // Over is over: a timeout that raced the CLI's exit, a paste that arrived late, a second abort.
    finished: row({
      exited: no,
      timeout: no,
      stopped: no,
      spawn_error: no,
      stdin_error: no,
    }),
  });
  assert.equal(decided, 66);
  assert.deepEqual(LOGIN_CLI.terminalStates, ["finished"]);
});
