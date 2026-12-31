import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * The three things `orchestrator infra` does to a stage that is more than one call, each as ONE lifecycle.
 * `commands/infra.ts` (`infra diff`, `infra deploy`), `remove.ts` (`infra remove`, also the preview expiry's
 * `--remove`) and `drift.ts` (`infra drift`) walk them with `phase()`; nothing else decides what comes
 * next. A step that only READS fires its event after the answer is known (the answer picks the event);
 * a step that CHANGES something fires its event first, so a step the lifecycle does not allow is refused
 * before it does anything.
 *
 * PLAN (`infra_plan`): the stage's program against its state, under the policy.
 *
 *   opened      the stage is open, nothing was read
 *   preflighted every secret the repository declares as required is held
 *   planned     the diff was read and the policy applied to it
 *   reported    `infra diff` printed the plan and the policy held (final)
 *   approved    `infra deploy`: the policy held and, when `--approve` named a digest, the plan is that one
 *   applied     the program ran and the stage was changed
 *   checked     no output holds a value stored as a secret
 *   published   the outputs are where other apps read them
 *   finished    the files `--env-out` and `--outputs-out` asked for are written (final)
 *   refused     a required secret is missing, the policy was violated or the plan is not the approved
 *               one: nothing was applied (final)
 *
 * `deploy` is never reached before `approve`, and `approve` is refused for a plan with a violation:
 * a deploy cannot run past the policy or past the plan a person reviewed. `publish` is never reached
 * before `check_outputs`: an output that holds a credential is never put where another app reads it.
 *
 * REMOVE (`infra_remove`): a stage taken down with everything it holds, in the one order that is safe.
 *
 *   requested   the stage's state was read, nothing was changed
 *   authorized  the stage is a preview, or the caller typed `remove <stage>`; no policy keeps a resource
 *   synced      the state was refreshed from the cloud and read again: what is gone already is dropped
 *   released    no resource in the state is marked protected or retained
 *   emptied     the stage's buckets and sites were emptied (one that holds objects cannot be deleted)
 *   removed     the stage's resources were deleted
 *   verified    the state holds no resource any more
 *   forgotten   the stage's published outputs are gone (final)
 *   refused     not confirmed, or the organisation's policy keeps a resource: nothing changed (final)
 *
 * The refresh comes first because a delete of something that no longer exists stops the whole removal, and
 * before the marks are lifted because it may write them again.
 * The marks are lifted before anything is deleted: a removal reports a retained resource as deleted and
 * leaves it running. The outputs are forgotten only after the resources are verified to be gone.
 *
 * DRIFT (`infra_drift`): the stage's state refreshed from what is there, then compared two ways.
 *
 *   opened      the stage is open
 *   snapshotted the checkpoint before the refresh was read
 *   refreshed   the state was refreshed from the cloud (this writes the cloud's truth into the state)
 *   reread      the checkpoint after the refresh was read
 *   compared    the program was diffed against the refreshed state (final)
 *
 * The `diff` of a state that was not refreshed reports a resource removed by hand as in place, so it is
 * refused before `refresh`, and the checkpoint before is read before the refresh writes over it.
 */
export interface InfraPlanFacts {
  /** `report`, `approve`, `refuse_policy`, `refuse_plan`: how many violations the policy found. */
  violations?: number;
  /** `approve`, `refuse_plan`: the plan is the one `--approve` named (true when it named none). */
  planMatches?: boolean;
}

const clean = (c: InfraPlanFacts): boolean => c.violations === 0;

export const infraPlanLifecycle = defineLifecycle<
  | "opened"
  | "preflighted"
  | "planned"
  | "reported"
  | "approved"
  | "applied"
  | "checked"
  | "published"
  | "finished"
  | "refused",
  | "secrets_held"
  | "secrets_missing"
  | "diff_read"
  | "report"
  | "approve"
  | "refuse_policy"
  | "refuse_plan"
  | "deploy"
  | "check_outputs"
  | "publish"
  | "finish",
  InfraPlanFacts
>({
  name: "infra_plan",
  initial: "opened",
  events: [
    "secrets_held",
    "secrets_missing",
    "diff_read",
    "report",
    "approve",
    "refuse_policy",
    "refuse_plan",
    "deploy",
    "check_outputs",
    "publish",
    "finish",
  ],
  states: {
    opened: {
      on: {
        secrets_held: { to: "preflighted" },
        secrets_missing: { to: "refused" },
      },
    },
    preflighted: { on: { diff_read: { to: "planned" } } },
    planned: {
      on: {
        report: { to: "reported", guard: clean },
        approve: {
          to: "approved",
          guard: (c: InfraPlanFacts) => clean(c) && c.planMatches === true,
        },
        refuse_policy: {
          to: "refused",
          guard: (c: InfraPlanFacts) =>
            typeof c.violations === "number" && c.violations > 0,
        },
        refuse_plan: {
          to: "refused",
          guard: (c: InfraPlanFacts) => clean(c) && c.planMatches === false,
        },
      },
    },
    reported: { terminal: true },
    approved: { on: { deploy: { to: "applied", effects: ["deploy"] } } },
    applied: { on: { check_outputs: { to: "checked" } } },
    checked: { on: { publish: { to: "published", effects: ["publish"] } } },
    published: { on: { finish: { to: "finished" } } },
    finished: { terminal: true },
    refused: { terminal: true },
  },
});

export interface InfraRemoveFacts {
  /** The stage is a preview, or the caller typed `remove <stage>`. */
  confirmed: boolean;
  /** How many of its resources the organisation's policy says are never deleted. */
  kept: number;
}

const removable = (c: InfraRemoveFacts): boolean => c.confirmed && c.kept === 0;

export const infraRemoveLifecycle = defineLifecycle<
  | "requested"
  | "authorized"
  | "synced"
  | "released"
  | "emptied"
  | "removed"
  | "verified"
  | "forgotten"
  | "refused",
  | "authorize"
  | "refuse"
  | "refresh"
  | "release"
  | "empty"
  | "remove"
  | "verify"
  | "forget",
  InfraRemoveFacts
>({
  name: "infra_remove",
  initial: "requested",
  events: [
    "authorize",
    "refuse",
    "refresh",
    "release",
    "empty",
    "remove",
    "verify",
    "forget",
  ],
  states: {
    requested: {
      on: {
        authorize: { to: "authorized", guard: removable },
        refuse: {
          to: "refused",
          guard: (c: InfraRemoveFacts) => !removable(c),
        },
      },
    },
    authorized: { on: { refresh: { to: "synced", effects: ["refresh"] } } },
    synced: { on: { release: { to: "released", effects: ["release"] } } },
    released: { on: { empty: { to: "emptied", effects: ["empty"] } } },
    emptied: { on: { remove: { to: "removed", effects: ["remove"] } } },
    removed: { on: { verify: { to: "verified" } } },
    verified: { on: { forget: { to: "forgotten", effects: ["forget"] } } },
    forgotten: { terminal: true },
    refused: { terminal: true },
  },
});

export const infraDriftLifecycle = defineLifecycle<
  "opened" | "snapshotted" | "refreshed" | "reread" | "compared",
  "snapshot" | "refresh" | "reread" | "diff"
>({
  name: "infra_drift",
  initial: "opened",
  events: ["snapshot", "refresh", "reread", "diff"],
  states: {
    opened: { on: { snapshot: { to: "snapshotted" } } },
    snapshotted: { on: { refresh: { to: "refreshed", effects: ["refresh"] } } },
    refreshed: { on: { reread: { to: "reread" } } },
    reread: { on: { diff: { to: "compared" } } },
    compared: { terminal: true },
  },
});
