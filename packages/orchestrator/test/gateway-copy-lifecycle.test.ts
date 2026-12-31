import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import {
  gatewayCopy,
  walkGatewayCopy,
} from "../src/host/gateway-copy-lifecycle.js";

/** Every (state, event) pair of the gateway copy lifecycle is decided here. */
describe("the gateway copy lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    missing: no,
    old_image: no,
    image_ok: no,
    bad_sum: no,
    counted: no,
    over_limit: no,
    declined: no,
    copy_done: no,
    settled: no,
  } as const;
  const restore = { op: "restore" } as const;
  const backup = { op: "backup" } as const;
  const restart = ["start-gateway-if-it-ran"];
  const settle = { to: "settled" } as const;
  const settleRestarting = { to: "settled", effects: restart } as const;

  it("decides every pair", () => {
    const decided = expectTable(gatewayCopy, {
      inspecting: {
        ...none,
        missing: { to: "absent" },
        old_image: { to: "too_old" },
        image_ok: { to: "ready" },
      },
      absent: { ...none, settled: settle },
      too_old: { ...none, settled: settle },
      ready: {
        ...none,
        // A damaged archive is a restore's: it is found before anything is stopped.
        bad_sum: [
          { to: "damaged", ctx: restore },
          { refused: "guard-refused", ctx: backup },
        ],
        counted: { to: "stopped", effects: ["stop-gateway"] },
        settled: settleRestarting,
      },
      damaged: { ...none, settled: settle },
      stopped: {
        ...none,
        over_limit: { to: "too_big" },
        declined: [
          { to: "refused", ctx: restore },
          { refused: "guard-refused", ctx: backup },
        ],
        copy_done: { to: "copied" },
        settled: settleRestarting,
      },
      too_big: { ...none, settled: settleRestarting },
      refused: { ...none, settled: settleRestarting },
      copied: { ...none, settled: settleRestarting },
      settled: { ...none },
    });
    expect(decided).toBe(90);
  });

  it("walks to the state before `settled`", () => {
    expect(
      walkGatewayCopy("backup", [
        "image_ok",
        "counted",
        "copy_done",
        "settled",
      ]),
    ).toEqual({ state: "copied", settled: true });
    expect(
      walkGatewayCopy("restore", ["image_ok", "bad_sum", "settled"]),
    ).toEqual({ state: "damaged", settled: true });
  });

  it("reports a run that never settled, and an empty one", () => {
    expect(walkGatewayCopy("backup", ["image_ok", "counted"])).toEqual({
      state: "stopped",
      settled: false,
    });
    expect(walkGatewayCopy("backup", [])).toEqual({
      state: "inspecting",
      settled: false,
    });
  });

  it("refuses an event the state does not answer, naming the state", () => {
    expect(() => walkGatewayCopy("restore", ["image_ok", "copy_done"])).toThrow(
      "gateway restore: the host's script reported copy_done in ready (no-transition)",
    );
    // The archive's check comes before the stop: a damaged sum after the count is not legal.
    expect(() =>
      walkGatewayCopy("restore", ["image_ok", "counted", "bad_sum"]),
    ).toThrow("bad_sum in stopped");
  });

  it("refuses a restore's event in a backup", () => {
    expect(() => walkGatewayCopy("backup", ["image_ok", "bad_sum"])).toThrow(
      "gateway backup: the host's script reported bad_sum in ready (guard-refused)",
    );
    expect(() =>
      walkGatewayCopy("backup", ["image_ok", "counted", "declined"]),
    ).toThrow("declined in stopped (guard-refused)");
  });

  it("refuses a word that is no event", () => {
    expect(() => walkGatewayCopy("backup", ["exploded"])).toThrow(
      "exploded in inspecting (unknown-event)",
    );
  });

  it("leaves nothing after settled", () => {
    expect(() =>
      walkGatewayCopy("backup", ["missing", "settled", "settled"]),
    ).toThrow("settled in settled");
  });
});
