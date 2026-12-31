import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { exposureLifecycle } from "../src/host/exposure-lifecycle.ts";

/** Every (state, event) pair of the exposure lifecycle is decided here. */
describe("the exposure lifecycle", () => {
  const closed = { to: "closed" } as const;
  const close = {
    to: "bootstrap_open",
    effects: ["apply-closing-firewall"],
  } as const;
  const fail = { to: "open_unreachable", effects: ["fail-loudly"] } as const;
  const no = { refused: "no-transition" } as const;

  it("decides every pair", () => {
    const decided = expectTable(exposureLifecycle, {
      unobserved: {
        observe_closed: closed,
        observe_open_reachable: close,
        observe_open_unreachable: fail,
        // Nothing has been applied, so nothing can have been closed or failed to close.
        close_applied: no,
        close_failed: no,
      },
      closed: {
        observe_closed: closed,
        observe_open_reachable: close,
        observe_open_unreachable: fail,
        close_applied: no,
        close_failed: no,
      },
      bootstrap_open: {
        observe_closed: closed,
        observe_open_reachable: close,
        observe_open_unreachable: fail,
        close_applied: closed,
        close_failed: fail,
      },
      open_unreachable: {
        observe_closed: closed,
        observe_open_reachable: close,
        observe_open_unreachable: fail,
        close_applied: no,
        close_failed: no,
      },
    });
    assert.equal(decided, 20);
  });

  it("liveness: the way out of every state is an observation, never a stored flag", () => {
    for (const s of exposureLifecycle.stateNames) {
      const on = exposureLifecycle.spec.states[s].on ?? {};
      assert.ok(Object.keys(on).includes("observe_closed"));
    }
  });
});
