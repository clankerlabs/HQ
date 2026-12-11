import { expectTable } from "../../src/machine/machine-test.js";
import {
  assertPodVerb,
  PodVerbRefused,
  podMachine,
  podStateOf,
  refusalFor,
} from "../../src/container/pod.machine.js";

const no = { refused: true } as const;
const write = { to: "provisioning", effects: ["write-record"] } as const;
const mark = { to: "tearing-down", effects: ["mark-tearing-down"] } as const;
const finish = { to: "tearing-down", effects: ["finish-removal"] } as const;

describe("the pod machine: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const pairs = expectTable(podMachine, {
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
      "needs-migration": {
        provision: no,
        sync: no,
        select: no,
        teardown: { to: "absent" },
        purge: { to: "purged" },
        fleet_sync: { to: "needs-migration" },
        provisioned: no,
        provisioned_stale: no,
        provision_failed: no,
        removed: no,
        removed_with_volumes: no,
      },
    });
    expect(pairs).toBe(77);
  });
});

describe("what the host observes", () => {
  it("maps the record to a state", () => {
    expect(podStateOf({ record: undefined })).toBe("absent");
    expect(podStateOf({ record: undefined, legacyLayout: true })).toBe(
      "needs-migration",
    );
    expect(podStateOf({ record: { v: 1 } })).toBe("needs-migration");
    expect(podStateOf({ record: { v: 2 } })).toBe("running");
    expect(podStateOf({ record: { v: 2, phase: "tearing-down" } })).toBe(
      "tearing-down",
    );
  });

  it("refuses a verb in a state that cannot take it, with a message that names the way out", () => {
    expect(refusalFor("absent", "select", "dev-al")).toBe(
      "select: dev-al holds no pod record — run provision first",
    );
    expect(refusalFor("absent", "sync", "dev-al")).toContain(
      "run provision first",
    );
    expect(refusalFor("purged", "sync", "dev-al")).toContain(
      "run provision first",
    );
    expect(refusalFor("tearing-down", "provision", "dev-al")).toContain(
      "run teardown again to finish it",
    );
    expect(refusalFor("needs-migration", "provision", "dev-al")).toContain(
      "v1 single container",
    );
    expect(refusalFor("running", "sync", "dev-al")).toBeUndefined();
    expect(() => assertPodVerb("absent", "select", "dev-al")).toThrow(
      PodVerbRefused,
    );
  });
});
