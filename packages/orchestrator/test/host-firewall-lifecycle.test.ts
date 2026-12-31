import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { hostFirewallLifecycle } from "../src/host/host-firewall-lifecycle.ts";

/** Every (state, event) pair of the host firewall lifecycle is decided here. */
describe("the host firewall lifecycle", () => {
  const confirmed = { to: "confirmed" } as const;
  const armed = {
    to: "armed",
    effects: ["confirm-fresh-connection"],
  } as const;
  const off = { to: "off" } as const;
  const no = { refused: "no-transition" } as const;
  // What a state that is not mid-confirmation does with each observation.
  const observing = {
    observe_unchanged: confirmed,
    observe_loaded: armed,
    observe_removed: off,
    // Nothing is armed, so there is nothing to confirm or to fail to confirm.
    confirm_ok: no,
    confirm_failed: no,
  };

  it("decides every pair", () => {
    const decided = expectTable(hostFirewallLifecycle, {
      unobserved: observing,
      confirmed: observing,
      off: observing,
      armed: {
        // Rules are loaded and the timer runs: only the confirmation moves it.
        observe_unchanged: no,
        observe_loaded: no,
        observe_removed: no,
        confirm_ok: { to: "confirmed", effects: ["cancel-rollback"] },
        confirm_failed: { to: "unconfirmed", effects: ["fail-loudly"] },
      },
      // The timer is left to roll the rules back; the next converge starts afresh.
      unconfirmed: observing,
    });
    assert.equal(decided, 25);
  });

  it("liveness: every state leaves by an observation or by the confirmation", () => {
    for (const s of hostFirewallLifecycle.stateNames) {
      const events = Object.keys(hostFirewallLifecycle.spec.states[s].on ?? {});
      assert.equal(
        events.some(
          (e) => e.startsWith("observe_") || e.startsWith("confirm_"),
        ),
        true,
      );
    }
  });

  it("never reaches `confirmed` from `armed` without the fresh connection", () => {
    const into = hostFirewallLifecycle.stateNames.filter((s) =>
      Object.entries(hostFirewallLifecycle.spec.states[s].on ?? {}).some(
        ([, t]) => (t as { to: string }).to === "confirmed" && s === "armed",
      ),
    );
    assert.deepEqual(into, ["armed"]);
    assert.deepEqual(
      Object.keys(hostFirewallLifecycle.spec.states.armed.on ?? {}),
      ["confirm_ok", "confirm_failed"],
    );
  });
});
