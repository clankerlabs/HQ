import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * What a provision does with the image and volumes of a checkpoint it restores
 * (`--from-checkpoint`, container/checkpoint.ts). The restore puts them on the host before the
 * container exists; if the provision then fails they are taken back, unless the container was
 * created by then (they are the container's). A retry of the same checkpoint finds what the first
 * run made and leaves it, and then there is nothing for this run to take back.
 *
 *   pending     no restore has answered yet
 *   made        this run made the image and the volumes
 *   reused      an earlier run made them; this run leaves them as they are
 *   discarding  the provision failed after this run made them: they are being taken back
 *   done        the provision finished                                             (terminal)
 *   unrestored  the provision failed before a restore made anything                (terminal)
 *   left        an earlier run's restore stands after this provision failed        (terminal)
 *   removed     taken back                                                          (terminal)
 *   kept        the container was created, so they stay with it                     (terminal)
 *   stuck       they could not be taken back; the same command again goes on        (terminal)
 *
 * The verb's `catch` used to hold this as an optional closure that the provision set once the
 * restore had made something: "was a restore made" was whether a function was there.
 */
const CHECKPOINT_RESTORE_STATES = [
  "pending",
  "made",
  "reused",
  "discarding",
  "done",
  "unrestored",
  "left",
  "removed",
  "kept",
  "stuck",
] as const;
export type CheckpointRestoreState = (typeof CHECKPOINT_RESTORE_STATES)[number];

const CHECKPOINT_RESTORE_EVENTS = [
  "restore_made",
  "restore_reused",
  "provision_ok",
  "provision_failed",
  "discard_removed",
  "discard_kept",
  "discard_failed",
] as const;
export type CheckpointRestoreEvent = (typeof CHECKPOINT_RESTORE_EVENTS)[number];

export const checkpointRestoreLifecycle = defineLifecycle<
  CheckpointRestoreState,
  CheckpointRestoreEvent
>({
  name: "checkpoint_restore",
  initial: "pending",
  events: CHECKPOINT_RESTORE_EVENTS,
  states: {
    pending: {
      on: {
        restore_made: { to: "made" },
        restore_reused: { to: "reused" },
        // No checkpoint was asked for, or the provision failed before the restore.
        provision_ok: { to: "done" },
        provision_failed: { to: "unrestored" },
      },
    },
    made: {
      on: {
        provision_ok: { to: "done" },
        provision_failed: { to: "discarding", effects: ["discard"] },
      },
    },
    reused: {
      on: {
        provision_ok: { to: "done" },
        provision_failed: { to: "left" },
      },
    },
    discarding: {
      on: {
        discard_removed: { to: "removed" },
        discard_kept: { to: "kept" },
        discard_failed: { to: "stuck" },
      },
    },
    done: { terminal: true },
    unrestored: { terminal: true },
    left: { terminal: true },
    removed: { terminal: true },
    kept: { terminal: true },
    stuck: { terminal: true },
  },
});

/** A pair the table refuses: a bug in the verb, never an answer of the host. */
export class CheckpointRestoreRefused extends Error {
  readonly state: CheckpointRestoreState;
  readonly event: CheckpointRestoreEvent;

  constructor(state: CheckpointRestoreState, event: CheckpointRestoreEvent) {
    super(`checkpoint restore: ${event} is not allowed while ${state}`);
    this.state = state;
    this.event = event;

    this.name = "CheckpointRestoreRefused";
  }
}

/** One provision's restore: its state, and how to take back what it made (set only while `made`). */
export interface RestoreTrack {
  state: CheckpointRestoreState;
  discard?: (() => Promise<boolean>) | undefined;
}

export const newRestoreTrack = (): RestoreTrack => ({
  state: checkpointRestoreLifecycle.initial,
});

/** Moves the track by `event`; returns the effects the table asks for. Throws for a refused pair. */
export function restoreAdvance(
  track: RestoreTrack,
  event: CheckpointRestoreEvent,
): readonly string[] {
  const r = transition(checkpointRestoreLifecycle, track.state, event);
  if (!r.ok) throw new CheckpointRestoreRefused(track.state, event);
  track.state = r.state;
  return r.effects;
}
