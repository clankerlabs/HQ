import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `host down` of a host whose stack the engine removes (a server, or a runtime declared as stage
 * resources), as one lifecycle. A host that is this machine and runs no declared runtime stops its
 * services with one script (`lifecycle-down.ts`) and has no phases.
 *
 * The state is the step the run has reached; each step is begun by the event that names it, and a step
 * that throws ends the verb unless it is one of the steps a removal that stopped half way may repeat.
 *
 * - `requested`: nothing was read.
 * - `checked`: the refusals passed (a protected resource, a pod still provisioned, a budget, a replica
 *   of the tunnel still up, a state that would not outlive the run).
 * - `imaged`: the images' stage is removed (a host with a declared runtime), or there was none.
 * - `lifted`: the protection on the host's own records is lifted (one apply, and only when the host has
 *   records to lift), or there was none. A removal that stopped half way starts again from here.
 * - `previewed`: `--dry-run` listed what would be removed and changed nothing.
 * - `destroyed`, `released`, `disarmed`, `dropped`: the stack is removed; the machines the program
 *   handed over are given back and asked again; an ephemeral host's timer ends; the gateway's tailnet
 *   device is stopped (a host with a declared runtime and a tailnet ingress). A step the host does not
 *   have is passed over with its event all the same.
 * - `down`: removed (`finish`).
 * - `abandoned`: a step failed and every attempt of the removal was used.
 *
 * `fail` is the removal's own retry: the tunnel is refused while the server it served still counts a
 * connection, and that clears in a minute, so the second apply of the same run finishes what the first
 * began. With attempts left (`attempt < attempts`) the run waits and goes back to `lifted`; with none it
 * is `abandoned` and the last error is the verb's.
 */
const retry = [
  {
    to: "lifted",
    guard: (c: { attempt: number; attempts: number }) => c.attempt < c.attempts,
    effects: ["log-retry", "wait"],
  },
  { to: "abandoned", effects: ["rethrow"] },
] as const;

export const hostDownLifecycle = defineLifecycle<
  | "requested"
  | "checked"
  | "imaged"
  | "lifted"
  | "previewed"
  | "destroyed"
  | "released"
  | "disarmed"
  | "dropped"
  | "down"
  | "abandoned",
  | "check"
  | "remove_images"
  | "lift"
  | "preview"
  | "destroy"
  | "release"
  | "disarm"
  | "drop_device"
  | "finish"
  | "fail",
  { attempt: number; attempts: number }
>({
  name: "host_down",
  initial: "requested",
  events: [
    "check",
    "remove_images",
    "lift",
    "preview",
    "destroy",
    "release",
    "disarm",
    "drop_device",
    "finish",
    "fail",
  ],
  states: {
    requested: { on: { check: { to: "checked" } } },
    checked: {
      on: { remove_images: { to: "imaged", effects: ["remove-images"] } },
    },
    imaged: {
      on: { lift: { to: "lifted", effects: ["lift-record-protection"] } },
    },
    lifted: {
      on: {
        preview: { to: "previewed", effects: ["list-steps"] },
        destroy: { to: "destroyed", effects: ["destroy-stack"] },
      },
    },
    previewed: { terminal: true },
    destroyed: {
      on: {
        release: { to: "released", effects: ["release-machines"] },
        fail: retry,
      },
    },
    released: {
      on: {
        disarm: { to: "disarmed", effects: ["disarm-expiry"] },
        fail: retry,
      },
    },
    disarmed: {
      on: {
        drop_device: { to: "dropped", effects: ["remove-tailnet-device"] },
        fail: retry,
      },
    },
    dropped: { on: { finish: { to: "down" }, fail: retry } },
    down: { terminal: true },
    abandoned: { terminal: true },
  },
});
