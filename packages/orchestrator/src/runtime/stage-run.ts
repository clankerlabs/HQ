import type { ExportedResource, StackHandle } from "../host/engine.js";
import type { Step } from "../host/dns-gate.js";
import { phase } from "../host/phase.js";
import {
  stageApplyLifecycle,
  stageRemoveLifecycle,
} from "./stage-lifecycle.js";

/**
 * Walks a stage through `stage_apply` and `stage_remove` (`stage-lifecycle.ts`). Each step is begun by
 * the event that names it, so a step out of order is refused before it does anything; what each run
 * does besides reading is what the machine names for the move.
 */

/**
 * The stage applied: read back (a stage that holds resources is refreshed first), previewed, and
 * `up` only when the preview holds a change. `onPreview` is told the steps before anything is applied.
 */
export async function applyStack(
  stack: StackHandle,
  onPreview: (steps: Step[]) => void,
): Promise<Step[]> {
  const run = phase(stageApplyLifecycle);
  run.fire("read");
  const held = (await stack.export()).resources.length > 0;
  if (run.fire("sync", { held }).includes("refresh")) await stack.refresh?.();
  run.fire("preview");
  const { steps } = await stack.preview();
  onPreview(steps);
  if (run.fire("apply", { changes: steps.length }).includes("up"))
    await stack.up();
  return steps;
}

export interface StageRemoval {
  /** The stage as it is held (opened, not read). */
  stack: StackHandle;
  /** What the removal does to each resource the stage holds. */
  steps: (held: readonly ExportedResource[]) => Step[];
  /** A dry run: list the steps and change nothing. */
  dryRun: boolean;
  /** The steps hold nothing that deletes or lets go of anything. */
  nothing: (steps: readonly Step[]) => boolean;
  /**
   * Apply the stage with only what is kept declared, before it is removed: opens the stage with that
   * input, applies it and returns it. Absent: the stage is removed as it is held.
   */
  narrow?: (held: readonly ExportedResource[]) => Promise<StackHandle>;
  /** The stage is removed too. With `narrow`, false leaves it holding what is kept. */
  destroy: boolean;
}

export type StageRemoved = "previewed" | "nothing" | "removed" | "kept";

/** The stage removed as `removal` says; what happened, the steps by name, and how long the removing took. */
export async function removeStack(
  removal: StageRemoval,
): Promise<{ steps: Step[]; ended: StageRemoved; ms: number }> {
  const run = phase(stageRemoveLifecycle);
  run.fire("read");
  const held = (await removal.stack.export()).resources;
  run.fire("list");
  const steps = removal.steps(held);
  run.fire("decide", {
    dryRun: removal.dryRun,
    nothing: removal.nothing(steps),
    narrow: removal.narrow !== undefined,
    destroy: removal.destroy,
  });
  const started = Date.now();
  let target = removal.stack;
  if (run.state === "narrowing") {
    run.fire("narrow");
    target = await removal.narrow!(held);
  }
  if (run.state === "narrowed" || run.state === "destroying") {
    if (run.fire("finish", { destroy: removal.destroy }).includes("destroy"))
      await target.destroy();
  }
  const ended = run.state;
  switch (ended) {
    case "previewed":
    case "nothing":
    case "removed":
    case "kept":
      return { steps, ended, ms: Date.now() - started };
    case "requested":
    case "read":
    case "listed":
    case "narrowing":
    case "narrowed":
    case "destroying":
      throw new Error(`stage_remove: ended in ${ended}, which is not final`);
    default: {
      const unreachable: never = ended;
      throw new Error(`stage_remove: unhandled state ${String(unreachable)}`);
    }
  }
}
