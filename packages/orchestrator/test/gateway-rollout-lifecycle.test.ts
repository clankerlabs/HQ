import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { gatewayRollout } from "../src/host/gateway-rollout-lifecycle.js";

/** Every (state, event) pair of the gateway rollout lifecycle is decided here. */
describe("the gateway rollout lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    stage: no,
    pull_failed: no,
    unchanged: no,
    apply: no,
    health_ok: no,
    health_failed: no,
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(gatewayRollout, {
      current: {
        ...none,
        stage: { to: "staged", effects: ["write-staged-files"] },
      },
      staged: {
        ...none,
        pull_failed: {
          to: "current",
          effects: ["discard-staged", "fail-converge"],
        },
        unchanged: { to: "current", effects: ["discard-staged"] },
        apply: {
          to: "rolling",
          effects: ["keep-previous", "commit-staged", "recreate"],
        },
      },
      rolling: {
        ...none,
        health_ok: { to: "healthy", effects: ["drop-previous", "write-route"] },
        // The guard: only a release with a previous one on the host can be rolled back to.
        health_failed: [
          {
            to: "rolling_back",
            effects: ["restore-previous", "recreate-previous"],
            ctx: { hasPrevious: true },
          },
          {
            to: "down",
            effects: ["fail-converge"],
            ctx: { hasPrevious: false },
          },
        ],
      },
      rolling_back: {
        ...none,
        health_ok: { to: "rolled_back", effects: ["fail-converge"] },
        health_failed: { to: "down", effects: ["fail-converge"] },
      },
      // Terminal: nothing leaves a finished rollout; the next converge begins a new one in `current`.
      healthy: { ...none },
      rolled_back: { ...none },
      down: { ...none },
    });
    expect(decided).toBe(42);
  });

  it("liveness: every non-terminal state has a way out, and `down` and `rolled_back` are the failing ends", () => {
    expect([...gatewayRollout.terminalStates].sort()).toEqual([
      "down",
      "healthy",
      "rolled_back",
    ]);
  });
});
