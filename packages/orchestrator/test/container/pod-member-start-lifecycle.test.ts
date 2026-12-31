import { expectTable } from "../../src/lifecycle/lifecycle-test.js";
import {
  podMemberStartEffects,
  podMemberStartLifecycle,
  podMemberStartStateOf,
  podStartAbandoned,
} from "../../src/container/pod-member-start-lifecycle.js";

describe("the on-demand member start lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const pairs = expectTable(podMemberStartLifecycle, {
      unstarted: {
        start: { to: "starting", effects: ["write-starting"] },
        verified: no,
        failed: no,
      },
      starting: {
        start: no,
        verified: { to: "started", effects: ["promote"] },
        failed: { to: "reverted", effects: ["revert", "reselect"] },
      },
      started: { start: no, verified: no, failed: no },
      reverted: { start: no, verified: no, failed: no },
    });
    expect(pairs).toBe(12);
  });

  it("reads the state from the record", () => {
    expect(podMemberStartStateOf(undefined, "acme/a")).toBe("unstarted");
    expect(podMemberStartStateOf({ started: ["acme/b"] }, "acme/a")).toBe(
      "unstarted",
    );
    expect(podMemberStartStateOf({ started: ["acme/a"] }, "acme/a")).toBe(
      "started",
    );
    expect(
      podMemberStartStateOf(
        { started: ["acme/a"], starting: { slug: "acme/a" } },
        "acme/a",
      ),
    ).toBe("starting");
    expect(podMemberStartEffects("started", "start")).toEqual([]);
    expect(podMemberStartEffects("starting", "failed")).toEqual([
      "revert",
      "reselect",
    ]);
  });

  it("an intent older than a run is abandoned; a younger one is in flight", () => {
    const now = new Date("2026-09-16T00:00:00Z");
    expect(podStartAbandoned({ at: "2026-09-15T23:00:00Z" }, now)).toBe(false);
    expect(podStartAbandoned({ at: "2026-09-15T22:00:00Z" }, now)).toBe(true);
    expect(podStartAbandoned({}, now)).toBe(true);
  });
});
