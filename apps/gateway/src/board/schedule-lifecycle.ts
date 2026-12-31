// A scheduled message (src/board/schedules.ts; the row of `board_schedules` holds its data), as one
// lifecycle. Its fields `next` (when the next send is due, or null) and `canceled` (who ended it and
// why, or null) say together whether it is over; this table is where that is decided.
//
//   pending   it has a send due (`next` is a time); a send that failed is still pending, with a later
//             `next` and one more `failures`
//   done      its last send landed (`next` is null, nothing ended it)
//   canceled  somebody or something ended it before its last send (`next` is null, `canceled` says
//             who and why: canceled, thread_deleted, revoked, dropped, failed)
//   off       an AUTOMATION only (src/board/automations.ts: a schedule with a `repeat`): it sends nothing until its
//             person turns it on again (`next` is null, `off` says who turned it off: them, or the board and why)
//
// Done and canceled are over: a send, a cancel or an end that finds the schedule over is refused, which
// is how "once, whatever raced" and "canceling twice is a no-op" are held. The state is DERIVED from the
// row (`scheduleState`), so there is nothing to keep in step; the writes that move it name the event.
//
//   sent               a send landed: the next one is armed while there is one (`ctx.more`), else done
//   send_failed        the send failed for its own reasons: tried again later, and canceled with the
//                      reason `failed` at the last allowed try (`ctx.failures`, counted with this one)
//   access_unreadable  what the send needs (its creator's access, or whether the host still admits them) could
//                      not be read: waits, and the wait is never counted against the schedule
//   cancel             its creator, or whoever manages the channel
//   end                the board ended it: its thread is gone, its creator lost access (the board's grants, or
//                      the gateway's own admission: a gate, a team, an invitation, the token) or the board
//                      dropped the message
//   turn_off, turn_on  its person, for an automation
//
// What would end a schedule for good (`end`, the last failed try) turns an automation off instead (`ctx.repeat`): it
// stays in its person's list, with why it stopped.
//
// The table test is test/schedule-lifecycle.test.mjs.
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export type ScheduleState = "pending" | "off" | "done" | "canceled";
export type ScheduleEvent =
  | "sent"
  | "send_failed"
  | "access_unreadable"
  | "cancel"
  | "end"
  | "turn_off"
  | "turn_on";
/** What the guards ask: is there a next send, is it an automation, and how many tries failed of how many. */
export interface ScheduleGuards {
  readonly more?: boolean;
  readonly repeat?: boolean;
  readonly failures?: number;
  readonly tries?: number;
}
const triedEnough = ({
  failures = 0,
  tries = Infinity,
}: ScheduleGuards): boolean => failures >= tries;

export const scheduleLifecycle = defineLifecycle<
  ScheduleState,
  ScheduleEvent,
  ScheduleGuards
>({
  name: "schedule",
  initial: "pending",
  events: [
    "sent",
    "send_failed",
    "access_unreadable",
    "cancel",
    "end",
    "turn_off",
    "turn_on",
  ],
  states: {
    pending: {
      on: {
        sent: [
          {
            to: "pending",
            guard: (ctx) => ctx.more === true,
            effects: ["arm-next", "clear-failures"],
          },
          { to: "done", effects: ["clear-next", "clear-failures"] },
        ],
        send_failed: [
          {
            to: "off",
            guard: (ctx) => ctx.repeat === true && triedEnough(ctx),
            effects: ["clear-next", "record-off"],
          },
          {
            to: "canceled",
            guard: triedEnough,
            effects: ["clear-next", "record-cancel"],
          },
          { to: "pending", effects: ["count-failure", "back-off"] },
        ],
        access_unreadable: { to: "pending", effects: ["wait-for-access"] },
        cancel: { to: "canceled", effects: ["clear-next", "record-cancel"] },
        end: [
          {
            to: "off",
            guard: (ctx) => ctx.repeat === true,
            effects: ["clear-next", "record-off"],
          },
          { to: "canceled", effects: ["clear-next", "record-cancel"] },
        ],
        turn_off: {
          to: "off",
          guard: (ctx) => ctx.repeat === true,
          effects: ["clear-next", "record-off"],
        },
      },
    },
    off: {
      on: {
        turn_on: { to: "pending", effects: ["arm-next", "clear-failures"] },
        cancel: { to: "canceled", effects: ["record-cancel"] },
      },
    },
    done: { terminal: true },
    canceled: { terminal: true },
  },
});

/** Which state a stored schedule is in: `canceled` says it was ended, `off` that it waits to be turned on, a missing `next` that it is over. */
export const scheduleState = (row: {
  readonly canceled: unknown;
  readonly off?: unknown;
  readonly next: number | null;
}): ScheduleState =>
  row.canceled
    ? "canceled"
    : row.off
      ? "off"
      : row.next === null
        ? "done"
        : "pending";
