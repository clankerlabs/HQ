import { expectTable } from "../../src/lifecycle/lifecycle-test.js";
import {
  CheckpointRestoreRefused,
  checkpointRestoreLifecycle,
  newRestoreTrack,
  restoreAdvance,
} from "../../src/container/checkpoint-restore-lifecycle.js";

describe("the checkpoint restore lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const restoreOnly = {
      provision_ok: no,
      provision_failed: no,
      discard_removed: no,
      discard_kept: no,
      discard_failed: no,
    } as const;
    const settled = {
      restore_made: no,
      restore_reused: no,
      ...restoreOnly,
    } as const;
    const pairs = expectTable(checkpointRestoreLifecycle, {
      pending: {
        restore_made: { to: "made" },
        restore_reused: { to: "reused" },
        provision_ok: { to: "done" },
        provision_failed: { to: "unrestored" },
        discard_removed: no,
        discard_kept: no,
        discard_failed: no,
      },
      made: {
        restore_made: no,
        restore_reused: no,
        provision_ok: { to: "done" },
        provision_failed: { to: "discarding", effects: ["discard"] },
        discard_removed: no,
        discard_kept: no,
        discard_failed: no,
      },
      reused: {
        restore_made: no,
        restore_reused: no,
        provision_ok: { to: "done" },
        provision_failed: { to: "left" },
        discard_removed: no,
        discard_kept: no,
        discard_failed: no,
      },
      discarding: {
        restore_made: no,
        restore_reused: no,
        provision_ok: no,
        provision_failed: no,
        discard_removed: { to: "removed" },
        discard_kept: { to: "kept" },
        discard_failed: { to: "stuck" },
      },
      done: settled,
      unrestored: settled,
      left: settled,
      removed: settled,
      kept: settled,
      stuck: settled,
    });
    expect(pairs).toBe(70);
  });
});

describe("one provision's restore", () => {
  it("a restore this run made is taken back when the provision fails", () => {
    const t = newRestoreTrack();
    restoreAdvance(t, "restore_made");
    expect(restoreAdvance(t, "provision_failed")).toEqual(["discard"]);
    expect(t.state).toBe("discarding");
    restoreAdvance(t, "discard_removed");
    expect(t.state).toBe("removed");
  });

  it("a container that was created keeps what the restore made", () => {
    const t = newRestoreTrack();
    restoreAdvance(t, "restore_made");
    restoreAdvance(t, "provision_failed");
    restoreAdvance(t, "discard_kept");
    expect(t.state).toBe("kept");
  });

  it("what could not be removed is its own end", () => {
    const t = newRestoreTrack();
    restoreAdvance(t, "restore_made");
    restoreAdvance(t, "provision_failed");
    restoreAdvance(t, "discard_failed");
    expect(t.state).toBe("stuck");
  });

  it("an earlier run's restore is never taken back by this one", () => {
    const t = newRestoreTrack();
    restoreAdvance(t, "restore_reused");
    expect(restoreAdvance(t, "provision_failed")).toEqual([]);
    expect(t.state).toBe("left");
  });

  it("a failure before any restore owes nothing, and a success ends it", () => {
    const failed = newRestoreTrack();
    expect(restoreAdvance(failed, "provision_failed")).toEqual([]);
    expect(failed.state).toBe("unrestored");
    const ok = newRestoreTrack();
    restoreAdvance(ok, "restore_made");
    restoreAdvance(ok, "provision_ok");
    expect(ok.state).toBe("done");
  });

  it("refuses a pair the table does not allow and names the state, changing nothing", () => {
    const t = newRestoreTrack();
    restoreAdvance(t, "restore_made");
    restoreAdvance(t, "provision_ok");
    expect(() => restoreAdvance(t, "provision_failed")).toThrow(
      CheckpointRestoreRefused,
    );
    expect(() => restoreAdvance(t, "provision_failed")).toThrow(
      /provision_failed is not allowed while done/,
    );
    expect(t.state).toBe("done");
  });
});
