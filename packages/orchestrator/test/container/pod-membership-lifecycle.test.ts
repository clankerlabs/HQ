import { expectTable } from "../../src/lifecycle/lifecycle-test.js";
import {
  daysSince,
  membershipEffects,
  membershipOf,
  podMembershipLifecycle,
} from "../../src/container/pod-membership-lifecycle.js";

const no = { refused: true } as const;

describe("the pod membership lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const pairs = expectTable(podMembershipLifecycle, {
      active: {
        authorised: { to: "active" },
        unauthorised: [
          {
            to: "unauthorised",
            effects: ["record-since", "close-pod"],
            ctx: {},
          },
          {
            to: "unauthorised",
            effects: ["record-since", "close-pod"],
            ctx: { offboard: "teardown" },
          },
          {
            to: "unauthorised",
            effects: ["record-since"],
            ctx: { offboard: "report" },
          },
        ],
        age_checked: no,
      },
      unauthorised: {
        authorised: { to: "active", effects: ["clear-since"] },
        unauthorised: [
          {
            to: "unauthorised",
            effects: ["report-age", "close-pod"],
            ctx: {},
          },
          {
            to: "unauthorised",
            effects: ["report-age"],
            ctx: { offboard: "report" },
          },
        ],
        age_checked: [
          {
            to: "torn_down",
            effects: ["teardown-pod"],
            ctx: { offboard: "teardown", days: 14, after: 14 },
          },
          {
            to: "unauthorised",
            effects: ["report-age", "close-pod"],
            ctx: { offboard: "teardown", days: 13, after: 14 },
          },
          {
            to: "unauthorised",
            effects: ["report-age"],
            ctx: { offboard: "report", days: 400 },
          },
          {
            to: "unauthorised",
            effects: ["report-age", "close-pod"],
            ctx: { offboard: "close", days: 400 },
          },
          {
            to: "unauthorised",
            effects: ["report-age", "close-pod"],
            ctx: {},
          },
        ],
      },
      torn_down: {
        authorised: no,
        unauthorised: no,
        age_checked: no,
      },
    });
    expect(pairs).toBe(9);
  });

  it("the default closes, a report does not, and teardown waits for the default age (14 days) when none is given", () => {
    expect(
      membershipEffects("unauthorised", "age_checked", {
        offboard: "teardown",
        days: 13,
      }).to,
    ).toBe("unauthorised");
    expect(
      membershipEffects("unauthorised", "age_checked", {
        offboard: "teardown",
        days: 14,
      }).to,
    ).toBe("torn_down");
    expect(
      membershipEffects("unauthorised", "age_checked", { days: 999 }).to,
    ).toBe("unauthorised");
  });

  it("reads the state and the age from the record", () => {
    expect(membershipOf(undefined)).toEqual({
      state: "active",
      since: undefined,
    });
    expect(
      membershipOf({
        membership: { state: "unauthorised", since: "2026-09-07T00:00:00Z" },
      }),
    ).toEqual({ state: "unauthorised", since: "2026-09-07T00:00:00Z" });
    expect(
      daysSince("2026-09-07T00:00:00Z", new Date("2026-09-16T12:00:00Z")),
    ).toBe(9);
    expect(daysSince("nonsense", new Date())).toBe(0);
  });
});
