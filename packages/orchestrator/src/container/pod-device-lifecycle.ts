import { defineLifecycle, transition } from "../lifecycle/lifecycle.js";

/**
 * A pod's tailnet device. The pod record holds the device id
 * once a join was verified; the id, not a name pattern, says which device is the pod's.
 *
 *   unregistered     no id in the record (a first provision, or a record an older engine wrote)
 *   registered       the record names the device by id
 *   stale_duplicate  registrations of the pod's OWN name beside the device (`-N`, offline or old),
 *                    none of them another pod's (`isOwnDeviceRegistration` decides that)
 *
 * The effects name what the caller does; the removal of a duplicate is the only time a device is
 * deleted by name, and the record's id is what is removed when the pod goes.
 */
export const podDeviceLifecycle = defineLifecycle({
  name: "pod_device",
  initial: "unregistered",
  events: [
    "join_verified",
    "duplicate_seen",
    "duplicate_removed",
    "device_lost",
    "pod_removed",
  ],
  states: {
    unregistered: {
      on: {
        join_verified: { to: "registered", effects: ["record-device-id"] },
        duplicate_seen: {
          to: "stale_duplicate",
          effects: ["remove-duplicates"],
        },
        duplicate_removed: { to: "unregistered" },
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        // Nothing names a device by id: the pod's own name (and `-N` duplicates no other pod holds) is all there is.
        pod_removed: { to: "unregistered", effects: ["remove-by-name"] },
      },
    },
    registered: {
      on: {
        join_verified: { to: "registered" },
        duplicate_seen: {
          to: "stale_duplicate",
          effects: ["remove-duplicates"],
        },
        duplicate_removed: { to: "registered" },
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        pod_removed: {
          to: "unregistered",
          effects: ["remove-by-id", "remove-by-name"],
        },
      },
    },
    stale_duplicate: {
      on: {
        join_verified: { to: "stale_duplicate" },
        duplicate_seen: {
          to: "stale_duplicate",
          effects: ["remove-duplicates"],
        },
        duplicate_removed: [
          {
            to: "registered",
            guard: (c: { deviceId?: string }) => !!c.deviceId,
          },
          { to: "unregistered" },
        ],
        device_lost: { to: "unregistered", effects: ["rejoin"] },
        pod_removed: {
          to: "unregistered",
          effects: ["remove-by-id", "remove-by-name"],
        },
      },
    },
  },
});

export type PodDeviceState = "unregistered" | "registered" | "stale_duplicate";

/** The state the record and the tailnet show: the recorded id, and whether duplicates of the pod's own name exist. */
export function podDeviceStateOf(c: {
  deviceId: string | undefined;
  duplicates: number;
}): PodDeviceState {
  if (c.duplicates > 0) return "stale_duplicate";
  return c.deviceId ? "registered" : "unregistered";
}

/** The effects the lifecycle asks for on `event` in `state` (none when the pair is refused). */
export function podDeviceEffects(
  state: PodDeviceState,
  event: "duplicate_seen" | "pod_removed" | "device_lost" | "join_verified",
  ctx: { deviceId?: string } = {},
): readonly string[] {
  const r = transition(podDeviceLifecycle, state, event, ctx);
  return r.ok ? r.effects : [];
}
