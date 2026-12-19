import { expectTable } from "../src/machine/machine-test.js";
import { pollMachine } from "../src/transport/poll.machine.js";

describe("the transport poll machine", () => {
  const no = { refused: "no-transition" } as const;
  const none = { probe_ok: no, probe_refused: no, probe_failed: no } as const;

  it("decides every pair", () => {
    const decided = expectTable(pollMachine, {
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
