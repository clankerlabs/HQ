// A task on a board, as a lifecycle (the reducer in src/board/model.ts holds a task's state; this table
// decides every move of it).
//
//   waiting    needs tasks that have not completed
//   ready      nothing holds it and nothing is awaited: claimable
//   claimed    a claim holds it until its lease ends
//   blocked    held for a person, whatever else it waits for
//   completed  done (terminal)
//   failed     a claim ended it with a reason; its owner can reopen it
//   canceled   its owner ended it (terminal)
//
// A task is made `waiting` when it names tasks to wait for and `ready` otherwise (the making is
// the event log's `task.created`, not a move of this table). A claim moves it on only with the
// next epoch, and a claim's own writes (renew, release, complete, fail) only while its epoch
// holds it: those two checks are about the claim, not the state, and stay in the reducer.
// The table test is test/task-lifecycle.test.mjs.
import {
  defineLifecycle,
  type Transition,
} from "@clankerlabs/common/core/lifecycle";
import type { TaskState } from "./types.ts";

export type TaskEvent =
  | "needs_changed"
  | "ready"
  | "claim"
  | "renew"
  | "release"
  | "expire"
  | "complete"
  | "fail"
  | "block"
  | "unblock"
  | "cancel"
  | "reopen";
/** What the guards ask: how many tasks it waits for. */
export interface TaskGuards {
  readonly needs: number;
}

/** Where a task goes when what it needs changes or a hold is lifted: waiting while it needs something, else ready. */
const byNeeds: readonly Transition<TaskState, TaskGuards>[] = [
  { to: "waiting", guard: (ctx) => ctx.needs > 0, effects: ["set-needs"] },
  { to: "ready", effects: ["set-needs"] },
];

export const taskLifecycle = defineLifecycle<TaskState, TaskEvent, TaskGuards>({
  name: "task",
  initial: "ready",
  events: [
    "needs_changed",
    "ready",
    "claim",
    "renew",
    "release",
    "expire",
    "complete",
    "fail",
    "block",
    "unblock",
    "cancel",
    "reopen",
  ],
  states: {
    waiting: {
      on: {
        needs_changed: byNeeds,
        ready: { to: "ready" },
        block: { to: "blocked", effects: ["hold"] },
        cancel: { to: "canceled", effects: ["end"] },
      },
    },
    ready: {
      on: {
        needs_changed: byNeeds,
        claim: { to: "claimed", effects: ["take-claim"] },
        block: { to: "blocked", effects: ["hold"] },
        cancel: { to: "canceled", effects: ["end"] },
      },
    },
    claimed: {
      on: {
        renew: { to: "claimed", effects: ["extend-lease"] },
        release: { to: "ready", effects: ["drop-claim"] },
        expire: { to: "ready", effects: ["drop-claim"] },
        complete: { to: "completed", effects: ["drop-claim", "store-result"] },
        fail: { to: "failed", effects: ["drop-claim", "store-reason"] },
        // A hold ends the claim it finds: the claim's holder is told by `claim_lost`.
        block: { to: "blocked", effects: ["drop-claim", "hold"] },
        cancel: { to: "canceled", effects: ["drop-claim", "end"] },
      },
    },
    blocked: {
      on: {
        // What it needs may change while held; it stays held.
        needs_changed: { to: "blocked", effects: ["set-needs"] },
        unblock: byNeeds.map((t) => ({ ...t, effects: ["lift-hold"] })),
        cancel: { to: "canceled", effects: ["end"] },
      },
    },
    completed: { terminal: true },
    failed: {
      on: {
        reopen: { to: "ready", effects: ["clear-reason"] },
        cancel: { to: "canceled", effects: ["end"] },
      },
    },
    canceled: { terminal: true },
  },
});
