import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  podDeviceEffects,
  podDeviceLifecycle,
  podDeviceStateOf,
} from "../../src/container/pod-device-lifecycle.ts";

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
    assert.equal(pairs, 15);
  });

  it("reads the state from the record's id and the duplicates seen", () => {
    assert.equal(
      podDeviceStateOf({ deviceId: undefined, duplicates: 0 }),
      "unregistered",
    );
    assert.equal(
      podDeviceStateOf({ deviceId: "d1", duplicates: 0 }),
      "registered",
    );
    assert.equal(
      podDeviceStateOf({ deviceId: "d1", duplicates: 2 }),
      "stale_duplicate",
    );
    assert.deepEqual(podDeviceEffects("registered", "pod_removed"), [
      "remove-by-id",
      "remove-by-name",
    ]);
  });
});
