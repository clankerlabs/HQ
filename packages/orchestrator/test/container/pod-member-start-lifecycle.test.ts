import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  podMemberStartEffects,
  podMemberStartLifecycle,
  podMemberStartStateOf,
  podStartAbandoned,
} from "../../src/container/pod-member-start-lifecycle.ts";

describe("the on-demand member start lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const pairs = expectTable(podMemberStartLifecycle, {
      unstarted: {
        start: { to: "starting", effects: ["write-starting"] },
        verified: no,
        failed: no,
      },
      starting: {
        start: no,
        verified: { to: "started", effects: ["promote"] },
        failed: { to: "reverted", effects: ["revert", "reselect"] },
      },
      started: { start: no, verified: no, failed: no },
      reverted: { start: no, verified: no, failed: no },
    });
    assert.equal(pairs, 12);
  });

  it("reads the state from the record", () => {
    assert.equal(podMemberStartStateOf(undefined, "acme/a"), "unstarted");
    assert.equal(
      podMemberStartStateOf({ started: ["acme/b"] }, "acme/a"),
      "unstarted",
    );
    assert.equal(
      podMemberStartStateOf({ started: ["acme/a"] }, "acme/a"),
      "started",
    );
    assert.equal(
      podMemberStartStateOf(
        { started: ["acme/a"], starting: { slug: "acme/a" } },
        "acme/a",
      ),
      "starting",
    );
    assert.deepEqual(podMemberStartEffects("started", "start"), []);
    assert.deepEqual(podMemberStartEffects("starting", "failed"), [
      "revert",
      "reselect",
    ]);
  });

  it("an intent older than a run is abandoned; a younger one is in flight", () => {
    const now = new Date("2026-09-16T00:00:00Z");
    assert.equal(podStartAbandoned({ at: "2026-09-15T23:00:00Z" }, now), false);
    assert.equal(podStartAbandoned({ at: "2026-09-15T22:00:00Z" }, now), true);
    assert.equal(podStartAbandoned({}, now), true);
  });
});
