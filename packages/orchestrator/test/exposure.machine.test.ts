import { expectTable } from "../src/machine/machine-test.js";
import { exposure } from "../src/host/exposure.machine.js";

/** Every (state, event) pair of the exposure machine is decided here. */
describe("the exposure machine", () => {
  const closed = { to: "closed" } as const;
  const close = {
    to: "bootstrap_open",
    effects: ["apply-closing-firewall"],
  } as const;
  const fail = { to: "open_unreachable", effects: ["fail-loudly"] } as const;
  const no = { refused: "no-transition" } as const;

  it("decides every pair", () => {
    const decided = expectTable(exposure, {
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
    expect(decided).toBe(20);
  });

  it("liveness: the way out of every state is an observation, never a stored flag", () => {
    for (const s of exposure.stateNames) {
      const on = exposure.spec.states[s].on ?? {};
      expect(Object.keys(on)).toContain("observe_closed");
    }
  });
});
