// The MCP identity lifecycle (packages/coordinator/src/mcp-identity-lifecycle.mjs): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { IDENTITY } from "@clankerlabs/coordinator/mcp-identity-lifecycle";
import { expectTable } from "./kit.mjs";

const no = { refused: "no-transition" };
const to = (state, effects) =>
  effects ? { to: state, effects } : { to: state };

test("mcp identity: every pair of (state, event) is decided", () => {
  const decided = expectTable(IDENTITY, {
    unasked: {
      ask: to("asking", ["ask"]),
      agent: no,
      person: no,
      failed: no,
      close: to("closed"),
    },
    // A second call shares the pending answer; a failure is forgotten so the next call asks again; a person's refusal is kept.
    asking: {
      ask: to("asking"),
      agent: to("agent", ["start-presence"]),
      person: to("refused"),
      failed: to("unasked", ["forget"]),
      close: to("closed"),
    },
    agent: {
      ask: to("agent"),
      agent: no,
      person: no,
      failed: no,
      close: to("closed", ["stop-presence"]),
    },
    refused: {
      ask: to("refused"),
      agent: no,
      person: no,
      failed: no,
      close: to("closed"),
    },
    // After the input closed an answer that arrives starts nothing: every event is refused.
    closed: { ask: no, agent: no, person: no, failed: no, close: no },
  });
  assert.equal(decided, 25);
  assert.deepEqual(IDENTITY.terminalStates, ["closed"]);
});
