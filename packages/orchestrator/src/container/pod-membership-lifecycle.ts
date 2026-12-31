import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * Whether a pod's owner is still allowed to hold it. Offboarding
 * is a state the pod record keeps, not a row in one run's summary:
 *
 *   active        the owner is allowed by at least one entry (the record says nothing)
 *   unauthorised  `fleet sync` saw a DEFINITIVE denial for every entry; the record holds
 *                 `membership: { state: "unauthorised", since }` so the report has an age, and
 *                 (unless the fleet says `report`) the pod is CLOSED: every container stopped,
 *                 nothing removed, again on every run that still sees the denial
 *   torn_down     the owner opted into `sync.offboard: teardown` and the age passed
 *
 * A transient failure (a GitHub error, no App installation) is never a verdict: it is a failed
 * row and changes nothing. Being allowed again clears the state, because the next provision
 * writes a record without it.
 */
export interface MembershipContext {
  /** `sync.offboard` (the fleet's), default `close`. */
  offboard?: "report" | "close" | "teardown";
  /** Whole days since the record says the owner was first seen unauthorised. */
  days?: number;
  /** `sync.offboardAfterDays`, default 14. */
  after?: number;
}

export const DEFAULT_OFFBOARD_AFTER_DAYS = 14;

/** A pod is closed unless the fleet asked only for a report. */
const closes = (c: MembershipContext) => (c.offboard ?? "close") !== "report";

const due = (c: MembershipContext) =>
  c.offboard === "teardown" &&
  (c.days ?? 0) >= (c.after ?? DEFAULT_OFFBOARD_AFTER_DAYS);

export const podMembershipLifecycle = defineLifecycle({
  name: "pod_membership",
  initial: "active",
  events: ["authorised", "unauthorised", "age_checked"],
  states: {
    active: {
      on: {
        authorised: { to: "active" },
        unauthorised: [
          {
            to: "unauthorised",
            guard: closes,
            effects: ["record-since", "close-pod"],
          },
          { to: "unauthorised", effects: ["record-since"] },
        ],
      },
    },
    unauthorised: {
      on: {
        authorised: { to: "active", effects: ["clear-since"] },
        unauthorised: [
          {
            to: "unauthorised",
            guard: closes,
            effects: ["report-age", "close-pod"],
          },
          { to: "unauthorised", effects: ["report-age"] },
        ],
        age_checked: [
          { to: "torn_down", guard: due, effects: ["teardown-pod"] },
          {
            to: "unauthorised",
            guard: closes,
            effects: ["report-age", "close-pod"],
          },
          { to: "unauthorised", effects: ["report-age"] },
        ],
      },
    },
    torn_down: { terminal: true },
  },
});

export type MembershipState = "active" | "unauthorised" | "torn_down";

/** What the pod record says about its owner. */
export function membershipOf(
  record: { membership?: { state?: string; since?: string } } | undefined,
): { state: MembershipState; since: string | undefined } {
  const m = record?.membership;
  return m?.state === "unauthorised" && m.since
    ? { state: "unauthorised", since: m.since }
    : { state: "active", since: undefined };
}

/** Whole days between an ISO time and `now`; 0 for a time that does not parse or lies ahead. */
export function daysSince(since: string | undefined, now: Date): number {
  const t = since ? Date.parse(since) : NaN;
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
}

/** The effects the lifecycle asks for on `event` from `state` (none when refused). */
export function membershipEffects(
  state: MembershipState,
  event: "authorised" | "unauthorised" | "age_checked",
  ctx: MembershipContext = {},
): { to: MembershipState | undefined; effects: readonly string[] } {
  const r = transition(podMembershipLifecycle, state, event, ctx);
  return r.ok
    ? { to: r.state as MembershipState, effects: r.effects }
    : { to: undefined, effects: [] };
}
