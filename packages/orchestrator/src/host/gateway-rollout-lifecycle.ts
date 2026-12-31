import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * One rollout of the gateway release on a host, as the converge script runs it
 * (`renderGatewaySection`, `host/converge.ts`). The script prints
 * `gateway-rollout: <state>` at every transition so a run can be read against this table, and
 * `gateway-rollout.test.ts` EXECUTES the script and walks what it printed through `step`.
 *
 * - `current`: the host runs the release the spec names, or nothing was changed (the state a
 *   converge begins and ends in when there is nothing to do, and the state a failed pull
 *   returns to: the running release was never touched).
 * - `staged`: the new env, credential and compose files are written BESIDE the live ones.
 *   Nothing live has been touched, so a failure here leaves the running release exactly as it was.
 * - `rolling`: the previous release's files were copied aside, the staged ones are live and the
 *   container is recreated on the new image; the script waits for `/healthz`.
 * - `healthy`: the new release answers. The previous copy is dropped and the route written.
 * - `rolling_back`: the new release never answered; the previous files are live again and the
 *   previous image is recreated.
 * - `rolled_back`: the previous release answers again. The converge still fails, naming the tag.
 * - `down`: nothing answers: a first start that failed, a previous image that is gone, or a
 *   previous release that does not answer either. The converge fails and says so.
 *
 * `hasPrevious` (the guard's context) is true when a previous release's files are kept AND its
 * image is still on the host.
 */
export const gatewayRolloutLifecycle = defineLifecycle<
  | "current"
  | "staged"
  | "rolling"
  | "healthy"
  | "rolling_back"
  | "rolled_back"
  | "down",
  | "stage"
  | "pull_failed"
  | "unchanged"
  | "apply"
  | "health_ok"
  | "health_failed",
  { hasPrevious: boolean }
>({
  name: "gateway_rollout",
  initial: "current",
  events: [
    "stage",
    "pull_failed",
    "unchanged",
    "apply",
    "health_ok",
    "health_failed",
  ],
  states: {
    current: {
      on: { stage: { to: "staged", effects: ["write-staged-files"] } },
    },
    staged: {
      on: {
        // The pull comes BEFORE any live file changes: a refusal leaves the host as it was.
        pull_failed: {
          to: "current",
          effects: ["discard-staged", "fail-converge"],
        },
        unchanged: { to: "current", effects: ["discard-staged"] },
        apply: {
          to: "rolling",
          effects: ["keep-previous", "commit-staged", "recreate"],
        },
      },
    },
    rolling: {
      on: {
        health_ok: { to: "healthy", effects: ["drop-previous", "write-route"] },
        health_failed: [
          {
            to: "rolling_back",
            guard: (ctx) => ctx.hasPrevious === true,
            effects: ["restore-previous", "recreate-previous"],
          },
          { to: "down", effects: ["fail-converge"] },
        ],
      },
    },
    rolling_back: {
      on: {
        health_ok: { to: "rolled_back", effects: ["fail-converge"] },
        health_failed: { to: "down", effects: ["fail-converge"] },
      },
    },
    healthy: { terminal: true },
    rolled_back: { terminal: true },
    down: { terminal: true },
  },
});
