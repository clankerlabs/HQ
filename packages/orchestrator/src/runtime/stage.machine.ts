import { defineMachine } from "../machine/machine.js";

/**
 * The two things a stage of a runtime is put through, each as ONE machine, whichever runtime it is
 * (compose: a pod's stage and the images' stage; kubernetes: a pod's stage and the host's front door).
 * `stage-run.ts` walks them; nothing else decides what comes next.
 *
 * APPLY (`stage_apply`): the stage is read back, then previewed, and only a preview that holds a change
 * is applied.
 *
 *   opened     the stage is open, nothing was read
 *   read       what the stage holds was read (`read`)
 *   current    the state is the machine's as it is now: a stage that holds resources is refreshed from
 *              the machine or cluster first (`sync`), so what was removed by hand shows in the preview
 *              and is made again; a new stage has nothing to refresh
 *   previewed  the diff was read
 *   applied    the preview held a change and `up` ran
 *   unchanged  the preview held none: nothing ran
 *
 * `preview` before `sync` is refused: a preview of a stale state reports a removed resource as unchanged.
 *
 * REMOVE (`stage_remove`): what the removal does is decided from what the stage holds, and then done in
 * the one order that is safe.
 *
 *   requested   nothing was read
 *   read        what the stage holds was read
 *   listed      the removal's steps were worked out, by name
 *   previewed   a dry run: the steps were listed and nothing changed (final)
 *   nothing     the stage holds nothing to remove (final)
 *   narrowing   the stage is about to be applied with only what is kept declared (a pod's volumes or
 *               claims), so the containers, networks and workloads go in that apply
 *   narrowed    that apply ran
 *   destroying  the stage is about to be removed as it is held
 *   removed     the stage is removed (final)
 *   kept        the narrowing ran and the stage stays, holding only what is kept (final)
 *
 * `destroy` is never reached before `narrow` where a removal narrows: removing a stage that still
 * declares its containers deletes the volumes with them.
 */
export interface StageApplyFacts {
  /** `sync`: the stage held resources when it was read. */
  held?: boolean;
  /** `apply`: how many changes the preview holds. */
  changes?: number;
}

export const stageApplyMachine = defineMachine<
  "opened" | "read" | "current" | "previewed" | "applied" | "unchanged",
  "read" | "sync" | "preview" | "apply",
  StageApplyFacts
>({
  name: "stage_apply",
  initial: "opened",
  events: ["read", "sync", "preview", "apply"],
  states: {
    opened: { on: { read: { to: "read" } } },
    read: {
      on: {
        sync: [
          {
            to: "current",
            guard: (c) => c.held === true,
            effects: ["refresh"],
          },
          { to: "current" },
        ],
      },
    },
    current: { on: { preview: { to: "previewed" } } },
    previewed: {
      on: {
        apply: [
          {
            to: "applied",
            guard: (c) => (c.changes ?? 0) > 0,
            effects: ["up"],
          },
          { to: "unchanged" },
        ],
      },
    },
    applied: { terminal: true },
    unchanged: { terminal: true },
  },
});

export interface StageRemoveFacts {
  /** `decide`: the caller asked for a dry run. */
  dryRun?: boolean;
  /** `decide`: the removal has no step that deletes or lets go of anything. */
  nothing?: boolean;
  /** `decide`: the removal applies the stage with only what is kept declared before it removes it. */
  narrow?: boolean;
  /** `finish` after a narrowing: the stage is removed too (else it stays, holding what is kept). */
  destroy?: boolean;
}

export const stageRemoveMachine = defineMachine<
  | "requested"
  | "read"
  | "listed"
  | "previewed"
  | "nothing"
  | "narrowing"
  | "narrowed"
  | "destroying"
  | "removed"
  | "kept",
  "read" | "list" | "decide" | "narrow" | "finish",
  StageRemoveFacts
>({
  name: "stage_remove",
  initial: "requested",
  events: ["read", "list", "decide", "narrow", "finish"],
  states: {
    requested: { on: { read: { to: "read" } } },
    read: { on: { list: { to: "listed" } } },
    listed: {
      on: {
        decide: [
          { to: "previewed", guard: (c) => c.dryRun === true },
          { to: "nothing", guard: (c) => c.nothing === true },
          { to: "narrowing", guard: (c) => c.narrow === true },
          { to: "destroying" },
        ],
      },
    },
    previewed: { terminal: true },
    nothing: { terminal: true },
    narrowing: {
      on: { narrow: { to: "narrowed", effects: ["apply-narrowed"] } },
    },
    narrowed: {
      on: {
        finish: [
          {
            to: "removed",
            guard: (c) => c.destroy === true,
            effects: ["destroy"],
          },
          { to: "kept" },
        ],
      },
    },
    destroying: {
      on: { finish: { to: "removed", effects: ["destroy"] } },
    },
    removed: { terminal: true },
    kept: { terminal: true },
  },
});
