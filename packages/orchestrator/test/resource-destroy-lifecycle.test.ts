import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { resourceDestroy } from "../src/host/resource-destroy-lifecycle.js";
import { phase } from "../src/host/phase.js";

/** Every (state, event) pair of the resource destroy lifecycle is decided here. */
describe("the resource destroy lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    unprotect: no,
    gate: no,
    empty: no,
    nothing_to_empty: no,
    delete: no,
  } as const;
  const bucket = { kind: "bucket" } as const;
  const database = { kind: "database" } as const;

  it("decides every pair", () => {
    const decided = expectTable(resourceDestroy, {
      declared: {
        ...none,
        unprotect: { to: "unprotected", effects: ["lift-protection"] },
      },
      unprotected: {
        ...none,
        gate: { to: "gated", effects: ["preview-delete"] },
      },
      gated: {
        ...none,
        // A bucket is emptied; a database has nothing to empty, and each event is refused for the other.
        empty: [
          { to: "emptied", effects: ["empty-bucket"], ctx: bucket },
          { refused: "guard-refused", ctx: database },
        ],
        nothing_to_empty: [
          { to: "emptied", ctx: database },
          { refused: "guard-refused", ctx: bucket },
        ],
      },
      emptied: {
        ...none,
        delete: { to: "deleted", effects: ["delete-resource"] },
      },
      deleted: { ...none },
    });
    expect(decided).toBe(25);
  });

  it("walks a bucket and a database from declared to deleted", () => {
    const bucketRun = phase(resourceDestroy);
    bucketRun.fire("unprotect");
    bucketRun.fire("gate");
    expect(bucketRun.fire("empty", bucket)).toEqual(["empty-bucket"]);
    bucketRun.fire("delete");
    expect(bucketRun.state).toBe("deleted");

    const dbRun = phase(resourceDestroy);
    dbRun.fire("unprotect");
    dbRun.fire("gate");
    dbRun.fire("nothing_to_empty", database);
    dbRun.fire("delete");
    expect(dbRun.state).toBe("deleted");
  });

  it("refuses to empty before the delete was read and gated, naming the state", () => {
    const run = phase(resourceDestroy);
    run.fire("unprotect");
    expect(() => run.fire("empty", bucket)).toThrow(
      "resource_destroy: empty is not legal in unprotected (no-transition)",
    );
    expect(run.state).toBe("unprotected");
  });

  it("refuses to delete a resource that was not emptied", () => {
    const run = phase(resourceDestroy);
    run.fire("unprotect");
    run.fire("gate");
    expect(() => run.fire("delete")).toThrow(
      "resource_destroy: delete is not legal in gated (no-transition)",
    );
  });
});
