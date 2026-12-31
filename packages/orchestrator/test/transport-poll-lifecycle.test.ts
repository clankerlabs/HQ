import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { pollLifecycle } from "../src/transport/poll-lifecycle.ts";

describe("the transport poll lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = { probe_ok: no, probe_refused: no, probe_failed: no } as const;

  it("decides every pair", () => {
    const decided = expectTable(pollLifecycle, {
      polling: {
        probe_ok: { to: "ready", ctx: { more: true } },
        // A key that is not the recorded one is refused at once, with attempts left.
        probe_refused: { to: "refused", ctx: { more: true } },
        probe_failed: [
          { to: "polling", effects: ["wait"], ctx: { more: true } },
          { to: "exhausted", ctx: { more: false } },
        ],
      },
      ready: none,
      refused: none,
      exhausted: none,
    });
    assert.equal(decided, 4 * 3);
  });
});
