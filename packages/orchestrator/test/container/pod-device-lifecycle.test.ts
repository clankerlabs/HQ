import { expectTable } from "../../src/lifecycle/lifecycle-test.js";
import {
  podDeviceEffects,
  podDeviceLifecycle,
  podDeviceStateOf,
} from "../../src/container/pod-device-lifecycle.js";

const dup = {
  to: "stale_duplicate",
  effects: ["remove-duplicates"],
} as const;
const gone = {
  to: "unregistered",
  effects: ["remove-by-id", "remove-by-name"],
} as const;

describe("the pod device lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const pairs = expectTable(podDeviceLifecycle, {
      unregistered: {
        join_verified: { to: "registered", effects: ["record-device-id"] },
        duplicate_seen: dup,
        duplicate_removed: { to: "unregistered" },
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        pod_removed: { to: "unregistered", effects: ["remove-by-name"] },
      },
      registered: {
        join_verified: { to: "registered" },
        duplicate_seen: dup,
        duplicate_removed: { to: "registered" },
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        pod_removed: gone,
      },
      stale_duplicate: {
        join_verified: { to: "stale_duplicate" },
        duplicate_seen: dup,
        duplicate_removed: [
          { to: "registered", ctx: { deviceId: "d1" } },
          { to: "unregistered", ctx: {} },
        ],
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        pod_removed: gone,
      },
    });
    expect(pairs).toBe(15);
  });

  it("reads the state from the record's id and the duplicates seen", () => {
    expect(podDeviceStateOf({ deviceId: undefined, duplicates: 0 })).toBe(
      "unregistered",
    );
    expect(podDeviceStateOf({ deviceId: "d1", duplicates: 0 })).toBe(
      "registered",
    );
    expect(podDeviceStateOf({ deviceId: "d1", duplicates: 2 })).toBe(
      "stale_duplicate",
    );
    expect(podDeviceEffects("registered", "pod_removed")).toEqual([
      "remove-by-id",
      "remove-by-name",
    ]);
  });
});
