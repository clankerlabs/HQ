import { expectTable } from "../src/machine/machine-test.js";
import { expiryEffects, expiryMachine } from "../src/host/expiry.machine.js";

describe("the host expiry machine: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const start = {
      to: "armed",
      effects: ["write-expiry", "start-timer"],
    } as const;
    const pairs = expectTable(expiryMachine, {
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
    expect(pairs).toBe(9);
  });

  it("names the effects of a move, and none for a refused one", () => {
    expect(expiryEffects("armed", "deadline")).toEqual([
      "sweep-scratch",
      "stop-containers",
      "record-expired",
    ]);
    expect(expiryEffects("unarmed", "deadline")).toEqual([]);
  });
});
