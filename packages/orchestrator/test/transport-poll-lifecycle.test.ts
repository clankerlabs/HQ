import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { pollLifecycle } from "../src/transport/poll-lifecycle.js";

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
    expect(decided).toBe(4 * 3);
  });
});
