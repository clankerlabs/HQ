import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { hostDownLifecycle } from "../src/host/down-lifecycle.js";
import { phase } from "../src/host/phase.js";

/** Every (state, event) pair of the host down machine is decided here. */
describe("the host down machine", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    check: no,
    remove_images: no,
    lift: no,
    preview: no,
    destroy: no,
    release: no,
    disarm: no,
    drop_device: no,
    finish: no,
    fail: no,
  } as const;
  const left = { attempt: 1, attempts: 3 } as const;
  const spent = { attempt: 3, attempts: 3 } as const;
  // A failed step starts the removal again while attempts are left, and ends it when none are.
  const failing = [
    { to: "lifted", effects: ["log-retry", "wait"], ctx: left },
    { to: "abandoned", effects: ["rethrow"], ctx: spent },
  ] as const;

  it("decides every pair", () => {
    const decided = expectTable(hostDownLifecycle, {
      requested: { ...none, check: { to: "checked" } },
      checked: {
        ...none,
        remove_images: { to: "imaged", effects: ["remove-images"] },
      },
      imaged: {
        ...none,
        lift: { to: "lifted", effects: ["lift-record-protection"] },
      },
      lifted: {
        ...none,
        preview: { to: "previewed", effects: ["list-steps"] },
        destroy: { to: "destroyed", effects: ["destroy-stack"] },
      },
      previewed: { ...none },
      destroyed: {
        ...none,
        release: { to: "released", effects: ["release-machines"] },
        fail: failing,
      },
      released: {
        ...none,
        disarm: { to: "disarmed", effects: ["disarm-expiry"] },
        fail: failing,
      },
      disarmed: {
        ...none,
        drop_device: { to: "dropped", effects: ["remove-tailnet-device"] },
        fail: failing,
      },
      dropped: { ...none, finish: { to: "down" }, fail: failing },
      down: { ...none },
      abandoned: { ...none },
    });
    expect(decided).toBe(110);
  });

  const toLifted = () => {
    const run = phase(hostDownLifecycle);
    for (const e of ["check", "remove_images", "lift"] as const) run.fire(e);
    return run;
  };

  it("walks a removal to down, and a dry run to previewed", () => {
    const run = toLifted();
    for (const e of [
      "destroy",
      "release",
      "disarm",
      "drop_device",
      "finish",
    ] as const)
      run.fire(e);
    expect(run.state).toBe("down");
    const dry = toLifted();
    dry.fire("preview");
    expect(dry.state).toBe("previewed");
  });

  it("starts the removal again after a failed step while attempts are left", () => {
    const run = toLifted();
    run.fire("destroy");
    run.fire("release");
    expect(run.fire("fail", { attempt: 1, attempts: 3 })).toEqual([
      "log-retry",
      "wait",
    ]);
    expect(run.state).toBe("lifted");
    run.fire("destroy");
    expect(run.state).toBe("destroyed");
  });

  it("gives up with the last error once every attempt is used", () => {
    const run = toLifted();
    run.fire("destroy");
    expect(run.fire("fail", { attempt: 3, attempts: 3 })).toEqual(["rethrow"]);
    expect(run.state).toBe("abandoned");
    expect(() => run.fire("destroy")).toThrow(
      "host_down: destroy is not legal in abandoned (no-transition)",
    );
  });

  it("refuses to remove the stack before the images and the protection were handled", () => {
    const run = phase(hostDownLifecycle);
    run.fire("check");
    expect(() => run.fire("destroy")).toThrow(
      "host_down: destroy is not legal in checked (no-transition)",
    );
  });

  it("refuses to release machines or disarm before the stack is removed", () => {
    const run = toLifted();
    expect(() => run.fire("release")).toThrow(
      "host_down: release is not legal in lifted (no-transition)",
    );
    expect(() => run.fire("disarm")).toThrow(
      "host_down: disarm is not legal in lifted (no-transition)",
    );
  });
});
