import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  daysSince,
  membershipEffects,
  membershipOf,
  podMembershipLifecycle,
} from "../../src/container/pod-membership-lifecycle.ts";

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
    assert.equal(pairs, 9);
  });

  it("the default closes, a report does not, and teardown waits for the default age (14 days) when none is given", () => {
    assert.equal(
      membershipEffects("unauthorised", "age_checked", {
        offboard: "teardown",
        days: 13,
      }).to,
      "unauthorised",
    );
    assert.equal(
      membershipEffects("unauthorised", "age_checked", {
        offboard: "teardown",
        days: 14,
      }).to,
      "torn_down",
    );
    assert.equal(
      membershipEffects("unauthorised", "age_checked", { days: 999 }).to,
      "unauthorised",
    );
  });

  it("reads the state and the age from the record", () => {
    assert.deepEqual(membershipOf(undefined), {
      state: "active",
      since: undefined,
    });
    assert.deepEqual(
      membershipOf({
        membership: { state: "unauthorised", since: "2026-09-07T00:00:00Z" },
      }),
      { state: "unauthorised", since: "2026-09-07T00:00:00Z" },
    );
    assert.equal(
      daysSince("2026-09-07T00:00:00Z", new Date("2026-09-16T12:00:00Z")),
      9,
    );
    assert.equal(daysSince("nonsense", new Date()), 0);
  });
});
