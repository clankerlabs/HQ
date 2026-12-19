import { defineMachine, step } from "../machine/machine.js";

/**
 * The read-plan-apply loop of `provision` and `sync`. A verb reads the pod's record on the host,
 * plans from it and applies the plan in a script that first checks, under the pod's flock, that
 * the record is still the one it planned from (`pod-guard`). When the host says it moved, the verb
 * reads again, a bounded number of times. A start a run left in the record is finished before a
 * plan is made, once, without using up a read.
 *
 *   reading             the record is being read; the next fact is whether a start was left in it
 *   finishing-leftover  a start a run left behind is verified and promoted or reverted
 *   applying            a plan from this read is being applied under the flock
 *   done                the script applied the plan                                       (terminal)
 *   exhausted           the record moved on every one of the reads                        (terminal)
 *
 * The loop's two counters travel with the state in a `PodRecordRead`, and `podRecordReadNext` is
 * the only thing that changes any of the three.
 */
export const POD_GUARD_ATTEMPTS = 4;

const POD_RECORD_READ_STATES = [
  "reading",
  "finishing-leftover",
  "applying",
  "done",
  "exhausted",
] as const;
export type PodRecordReadState = (typeof POD_RECORD_READ_STATES)[number];

const POD_RECORD_READ_EVENTS = [
  "read",
  "leftover_finished",
  "applied",
  "moved",
] as const;
export type PodRecordReadEvent = (typeof POD_RECORD_READ_EVENTS)[number];

/** What the guards of the table look at. */
export interface PodRecordReadContext {
  /** `read`: a start is left in the record and this verb finishes it now. */
  leftoverPending?: boolean;
  /** `read`: the leftover was finished already in this loop. */
  leftoverDone?: boolean;
  /** `moved`: the read this plan came from (1-based). */
  attempt?: number;
}

const finishesLeftover = (c: PodRecordReadContext) =>
  c.leftoverPending === true && c.leftoverDone !== true;
const outOfReads = (c: PodRecordReadContext) =>
  (c.attempt ?? 0) >= POD_GUARD_ATTEMPTS;

export const podRecordReadMachine = defineMachine<
  PodRecordReadState,
  PodRecordReadEvent,
  PodRecordReadContext
>({
  name: "pod_record_read",
  initial: "reading",
  events: POD_RECORD_READ_EVENTS,
  states: {
    reading: {
      on: {
        read: [
          {
            to: "finishing-leftover",
            guard: finishesLeftover,
            effects: ["finish-leftover-start"],
          },
          { to: "applying", effects: ["plan-and-apply"] },
        ],
      },
    },
    "finishing-leftover": {
      // The record is read again; the read it replaces is not counted.
      on: { leftover_finished: { to: "reading", effects: ["read-again"] } },
    },
    applying: {
      on: {
        applied: { to: "done" },
        moved: [
          { to: "exhausted", guard: outOfReads },
          { to: "reading", effects: ["read-again"] },
        ],
      },
    },
    done: { terminal: true },
    exhausted: { terminal: true },
  },
});

/** A loop in progress: the state and what the table's guards count. */
export interface PodRecordRead {
  readonly state: PodRecordReadState;
  /** 1 on the first read; one more each time the host said the record moved. */
  readonly attempt: number;
  /** A leftover start was finished in this loop. */
  readonly leftoverDone: boolean;
}

export const podRecordReadStart = (): PodRecordRead => ({
  state: podRecordReadMachine.initial,
  attempt: 1,
  leftoverDone: false,
});

/** A (state, event) pair the table refuses: a bug in the verb, never a host answer. */
export class PodRecordReadRefused extends Error {
  constructor(
    readonly state: PodRecordReadState,
    readonly event: PodRecordReadEvent,
  ) {
    super(`pod record read: ${event} is not allowed while ${state}`);
    this.name = "PodRecordReadRefused";
  }
}

const contextOf = (
  loop: PodRecordRead,
  facts: { leftoverPending?: boolean },
): PodRecordReadContext => ({
  leftoverPending: facts.leftoverPending === true,
  leftoverDone: loop.leftoverDone,
  attempt: loop.attempt,
});

/**
 * The loop after `event`. `leftoverPending` is the fact `read` carries: a start is left in the
 * record that this verb finishes now. Throws `PodRecordReadRefused` for a pair the table refuses.
 */
export function podRecordReadNext(
  loop: PodRecordRead,
  event: PodRecordReadEvent,
  facts: { leftoverPending?: boolean } = {},
): PodRecordRead {
  const r = step(
    podRecordReadMachine,
    loop.state,
    event,
    contextOf(loop, facts),
  );
  if (!r.ok) throw new PodRecordReadRefused(loop.state, event);
  const state = r.state;
  switch (state) {
    case "reading":
      return {
        state,
        attempt: event === "moved" ? loop.attempt + 1 : loop.attempt,
        leftoverDone: loop.leftoverDone || event === "leftover_finished",
      };
    case "finishing-leftover":
    case "applying":
    case "done":
    case "exhausted":
      return { ...loop, state };
    default: {
      const unreachable: never = state;
      throw new Error(
        `pod record read: unhandled state ${String(unreachable)}`,
      );
    }
  }
}

/** The effects the table asks for on `event` (none when the pair is refused). */
export function podRecordReadEffects(
  loop: PodRecordRead,
  event: PodRecordReadEvent,
  facts: { leftoverPending?: boolean } = {},
): readonly string[] {
  const r = step(
    podRecordReadMachine,
    loop.state,
    event,
    contextOf(loop, facts),
  );
  return r.ok ? r.effects : [];
}
