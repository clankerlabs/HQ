import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `hq host move --from <id> --to <id>`: how far a move of a host and its pods is, as one lifecycle.
 *
 * Each run OBSERVES what is true and does the one step the lifecycle's state names, then feeds the
 * outcome in as an event; the record (`.orchestrator/move/<from>--<to>.json`, names and counts, never a
 * value) keeps the state, so a run that dies anywhere leaves the next one at the same place and every
 * step can be done again. Nothing is ever deleted on the source: going back is starting it again.
 *
 * - `planned`: nothing has changed. Both host specs and the fleet were read; the people on the source
 *   are known; refusals (a pod that would not fit, a target that already holds those pods) are listed.
 * - `target_up`: the target exists, holds the stored credentials a second host needs (the broker
 *   secret and the App's values, copied from the source's store; what it already held is left), and
 *   its gateway runs, empty.
 * - `frozen`: the source's gateway and every pod container were stopped, so nothing writes to the data
 *   being copied. The record names exactly the containers the move stopped.
 * - `copied`: the gateway's data and every pod's volumes are on the target, each checked against the
 *   digest the source read.
 * - `cut_over`: each pod is provisioned on the target from the same fleet file, on the copied volumes.
 * - `verified`: the target's gateway holds what the source's did and every pod runs there. The move
 *   prints what a person must still do (the name, the App's callback, the new `--server`).
 *
 * `refused` (something in the way, nothing changed), `mismatch` (a copy or a check differs) and
 * `unfroze` (`--unfreeze`: the source's containers started again) leave the state where it is, or
 * return it to `target_up` before anything runs on the target.
 */
export const hostMoveLifecycle = defineLifecycle({
  name: "host_move",
  initial: "planned",
  events: [
    "refused",
    "target_ready",
    "froze",
    "copied",
    "cut_over",
    "verified",
    "mismatch",
    "unfroze",
  ],
  states: {
    planned: {
      on: {
        refused: { to: "planned", effects: ["report-refusals"] },
        target_ready: {
          to: "target_up",
          effects: ["secrets-copied", "target-up"],
        },
      },
    },
    target_up: {
      on: {
        refused: { to: "target_up", effects: ["report-refusals"] },
        target_ready: { to: "target_up" },
        froze: { to: "frozen", effects: ["source-stopped"] },
        // A freeze that died partway left some containers stopped: they start again.
        unfroze: { to: "target_up", effects: ["source-started"] },
      },
    },
    frozen: {
      on: {
        refused: { to: "frozen", effects: ["report-refusals"] },
        froze: { to: "frozen", effects: ["source-stopped"] },
        copied: { to: "copied", effects: ["data-copied"] },
        mismatch: { to: "frozen", effects: ["report-mismatch"] },
        unfroze: { to: "target_up", effects: ["source-started"] },
      },
    },
    copied: {
      on: {
        refused: { to: "copied", effects: ["report-refusals"] },
        copied: { to: "copied" },
        cut_over: { to: "cut_over", effects: ["pods-provisioned"] },
        unfroze: { to: "target_up", effects: ["source-started"] },
      },
    },
    cut_over: {
      on: {
        refused: { to: "cut_over", effects: ["report-refusals"] },
        cut_over: { to: "cut_over", effects: ["pods-provisioned"] },
        verified: { to: "verified", effects: ["print-handover"] },
        mismatch: { to: "cut_over", effects: ["report-mismatch"] },
        // The target's pods exist: the source starts, and both now hold the same people.
        unfroze: {
          to: "cut_over",
          effects: ["source-started", "warn-both-up"],
        },
      },
    },
    verified: { terminal: true },
  },
});

export type MoveState = (typeof hostMoveLifecycle.stateNames)[number];
export type MoveEvent = (typeof hostMoveLifecycle.events)[number];
