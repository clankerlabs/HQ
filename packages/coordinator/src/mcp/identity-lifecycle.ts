// Who an MCP server's tools act as, as one lifecycle (src/mcp/server.ts runs it). DATA only: the server holds
// the pending answer and does the effects a transition names. Table: test/mcp-identity-lifecycle.test.ts.
//
// An MCP server is an agent's tool: what it posts and claims is the agent's, so under a person's token
// no tool runs. The identity is asked once and kept, but not every answer is: a person's refusal is
// kept (it will not change within this process), a failure to ask (the gateway is down, the sign-in
// ran out) is asked again at the next call. Presence (the heartbeat that shows the agent online)
// starts when, and only when, the identity turns out to be an agent's.
//
//   unasked   nothing asked yet, or the last ask failed and is forgotten
//   asking    asked; the answer is pending, and every call shares it
//   agent     the identity is an agent's, and presence runs
//   refused   the token is a person's: kept, every call is told why
//   closed    the client's input closed: presence is stopped, and no answer starts it again
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

export const identityLifecycle = defineLifecycle({
  name: "mcp_identity",
  initial: "unasked",
  events: ["ask", "agent", "person", "failed", "close"],
  states: {
    unasked: {
      on: { ask: { to: "asking", effects: ["ask"] }, close: { to: "closed" } },
    },
    asking: {
      on: {
        // A second call shares the pending answer.
        ask: { to: "asking" },
        agent: { to: "agent", effects: ["start-presence"] },
        person: { to: "refused" },
        failed: { to: "unasked", effects: ["forget"] },
        close: { to: "closed" },
      },
    },
    agent: {
      on: {
        ask: { to: "agent" },
        close: { to: "closed", effects: ["stop-presence"] },
      },
    },
    refused: { on: { ask: { to: "refused" }, close: { to: "closed" } } },
    // A call that is still running when the input closes may still ask, and an answer may still come:
    // each is refused, so nothing starts after the end.
    closed: { terminal: true },
  },
});
