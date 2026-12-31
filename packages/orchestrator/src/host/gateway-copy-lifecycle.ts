import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * One run of `hq gateway backup` or `hq gateway restore` on a host (`host/gateway-data.ts`), as the
 * script runs it. The script prints `@@HQ-EVENT@@ <event>` at each point where something was
 * observed, the engine feeds the lines through this machine, and the state it ends in is the outcome:
 * no other mark decides it. `gateway-copy-lifecycle.test.ts` and `gateway-data.test.ts` EXECUTE the
 * scripts and check what they printed against the table.
 *
 * - `inspecting`: the script began.
 * - `absent`: the host has no gateway container. Nothing was touched.
 * - `too_old`: the gateway's image has no backup command. Nothing was stopped.
 * - `ready`: the container is there and its image has the commands.
 * - `damaged` (a restore): the archive reached the host with another SHA-256 than it left with. Refused
 *   BEFORE the gateway is stopped.
 * - `stopped`: the gateway was stopped (when it ran) and its data counted. Its data are live SQLite
 *   databases, so nothing reads or writes the volume before this.
 * - `too_big`: the data is more than one copy carries.
 * - `refused` (a restore): the volume holds data and `--replace` was not given, or the gateway's own
 *   restore declined.
 * - `copied`: the archive was packed (backup) or put in place (restore).
 * - `settled`: the script left the gateway as it found it: started again when it ran before, whatever
 *   state it ended in. Every run, a failed one included, ends here; a run that never reaches it left
 *   a gateway that may still be stopped, and the engine says so.
 *
 * `bad_sum` and `declined` belong to a restore: a backup never sees them.
 */
export const gatewayCopyLifecycle = defineLifecycle<
  | "inspecting"
  | "absent"
  | "too_old"
  | "ready"
  | "damaged"
  | "stopped"
  | "too_big"
  | "refused"
  | "copied"
  | "settled",
  | "missing"
  | "old_image"
  | "image_ok"
  | "bad_sum"
  | "counted"
  | "over_limit"
  | "declined"
  | "copy_done"
  | "settled",
  { op: "backup" | "restore" }
>({
  name: "gateway_copy",
  initial: "inspecting",
  events: [
    "missing",
    "old_image",
    "image_ok",
    "bad_sum",
    "counted",
    "over_limit",
    "declined",
    "copy_done",
    "settled",
  ],
  states: {
    inspecting: {
      on: {
        missing: { to: "absent" },
        old_image: { to: "too_old" },
        image_ok: { to: "ready" },
      },
    },
    absent: { on: { settled: { to: "settled" } } },
    too_old: { on: { settled: { to: "settled" } } },
    ready: {
      on: {
        bad_sum: {
          to: "damaged",
          guard: (c) => c.op === "restore",
        },
        counted: { to: "stopped", effects: ["stop-gateway"] },
        settled: { to: "settled", effects: ["start-gateway-if-it-ran"] },
      },
    },
    damaged: { on: { settled: { to: "settled" } } },
    stopped: {
      on: {
        over_limit: { to: "too_big" },
        declined: { to: "refused", guard: (c) => c.op === "restore" },
        copy_done: { to: "copied" },
        settled: { to: "settled", effects: ["start-gateway-if-it-ran"] },
      },
    },
    too_big: {
      on: {
        settled: { to: "settled", effects: ["start-gateway-if-it-ran"] },
      },
    },
    refused: {
      on: {
        settled: { to: "settled", effects: ["start-gateway-if-it-ran"] },
      },
    },
    copied: {
      on: {
        settled: { to: "settled", effects: ["start-gateway-if-it-ran"] },
      },
    },
    settled: { terminal: true },
  },
});

type GatewayCopyState = (typeof gatewayCopyLifecycle.stateNames)[number];

/** Where a run ended: the state before `settled`, and whether the gateway was left as it was found. */
export interface GatewayCopyEnd {
  state: GatewayCopyState;
  settled: boolean;
}

/**
 * The events a script printed, in order, walked through the lifecycle. An event the lifecycle refuses, or
 * a word that is no event, throws: the script and the table disagree. Nothing printed is `inspecting`.
 */
export function walkGatewayCopy(
  op: "backup" | "restore",
  events: readonly string[],
): GatewayCopyEnd {
  let state: GatewayCopyState = gatewayCopyLifecycle.initial;
  let before: GatewayCopyState = state;
  for (const event of events) {
    const r = transition(gatewayCopyLifecycle, state, event, { op });
    if (!r.ok)
      throw new Error(
        `gateway ${op}: the host's script reported ${event} in ${state} (${r.reason})`,
      );
    before = state;
    state = r.state;
  }
  return state === "settled"
    ? { state: before, settled: true }
    : { state, settled: false };
}
