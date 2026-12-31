import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  assertPodVerb,
  PodVerbRefused,
  podLifecycle,
  podStateOf,
  refusalFor,
} from "../../src/container/pod-lifecycle.ts";

const no = { refused: true } as const;
const write = { to: "provisioning", effects: ["write-record"] } as const;
const mark = { to: "tearing-down", effects: ["mark-tearing-down"] } as const;
const finish = { to: "tearing-down", effects: ["finish-removal"] } as const;

describe("the pod lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const pairs = expectTable(podLifecycle, {
      absent: {
        provision: write,
        sync: no,
        select: no,
        teardown: { to: "absent" },
        purge: { to: "absent" },
        fleet_sync: no,
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
      provisioning: {
        provision: no,
        sync: no,
        select: no,
        teardown: no,
        purge: no,
        fleet_sync: no,
        provisioned: { to: "running" },
        provisioned_stale: { to: "stale" },
        provision_failed: [
          { to: "running", ctx: { hadRecord: true } },
          { to: "absent", ctx: { hadRecord: false } },
        ],
        removed: no,
        removed_with_volumes: no,
      },
      running: {
        provision: write,
        sync: { to: "running" },
        select: { to: "running" },
        teardown: mark,
        purge: mark,
        fleet_sync: write,
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
      stale: {
        provision: write,
        sync: { to: "stale" },
        select: { to: "stale" },
        teardown: mark,
        purge: mark,
        fleet_sync: write,
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
      "tearing-down": {
        provision: no,
        sync: no,
        select: no,
        teardown: finish,
        purge: finish,
        fleet_sync: finish,
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: { to: "absent", effects: ["delete-record"] },
        removed_with_volumes: { to: "purged", effects: ["delete-record"] },
      },
      purged: {
        provision: write,
        sync: no,
        select: no,
        teardown: { to: "purged" },
        purge: { to: "purged" },
        fleet_sync: no,
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
      "single-container": {
        provision: no,
        sync: no,
        select: no,
        teardown: { to: "absent" },
        purge: { to: "purged" },
        fleet_sync: { to: "single-container" },
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
    });
    assert.equal(pairs, 77);
  });
});

describe("what the host observes", () => {
  it("maps the record to a state", () => {
    assert.equal(podStateOf({ record: undefined }), "absent");
    assert.equal(podStateOf({ record: { v: 1 } }), "single-container");
    assert.equal(podStateOf({ record: { v: 2 } }), "running");
    assert.equal(
      podStateOf({ record: { v: 2, phase: "tearing-down" } }),
      "tearing-down",
    );
  });

  it("refuses a verb in a state that cannot take it, with a message that names the way out", () => {
    assert.equal(
      refusalFor("absent", "select", "dev-al"),
      "select: dev-al holds no pod record — run provision first",
    );
    assert.ok(
      refusalFor("absent", "sync", "dev-al")?.includes("run provision first"),
    );
    assert.ok(
      refusalFor("purged", "sync", "dev-al")?.includes("run provision first"),
    );
    assert.ok(
      refusalFor("tearing-down", "provision", "dev-al")?.includes(
        "run teardown again to finish it",
      ),
    );
    assert.ok(
      refusalFor("single-container", "provision", "dev-al")?.includes(
        "single container",
      ),
    );
    assert.equal(refusalFor("running", "sync", "dev-al"), undefined);
    assert.throws(
      () => assertPodVerb("absent", "select", "dev-al"),
      PodVerbRefused,
    );
  });
});
