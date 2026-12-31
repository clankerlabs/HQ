import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { expiryLifecycle } from "../src/host/expiry-lifecycle.ts";

describe("the host expiry lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const start = {
      to: "armed",
      effects: ["write-expiry", "start-timer"],
    } as const;
    const pairs = expectTable(expiryLifecycle, {
      unarmed: {
        arm: start,
        // Nothing waits on a host with no end: the timer's moment cannot come.
        deadline: { refused: true },
        disarm: { to: "unarmed" },
      },
      armed: {
        arm: start,
        deadline: {
          to: "expired",
          effects: ["sweep-scratch", "stop-containers", "record-expired"],
        },
        disarm: { to: "unarmed", effects: ["remove-expiry"] },
      },
      expired: {
        arm: start,
        // The timer ends after it has stopped the host: a second deadline does not arrive.
        deadline: { refused: true },
        disarm: { to: "unarmed", effects: ["remove-expiry"] },
      },
    });
    assert.equal(pairs, 9);
  });
});
