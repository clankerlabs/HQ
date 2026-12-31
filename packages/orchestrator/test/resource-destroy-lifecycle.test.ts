import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { resourceDestroyLifecycle } from "../src/host/resource-destroy-lifecycle.ts";
import { phase } from "../src/host/phase.ts";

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
    const decided = expectTable(resourceDestroyLifecycle, {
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
    assert.equal(decided, 25);
  });

  it("walks a bucket and a database from declared to deleted", () => {
    const bucketRun = phase(resourceDestroyLifecycle);
    bucketRun.fire("unprotect");
    bucketRun.fire("gate");
    assert.deepEqual(bucketRun.fire("empty", bucket), ["empty-bucket"]);
    bucketRun.fire("delete");
    assert.equal(bucketRun.state, "deleted");

    const dbRun = phase(resourceDestroyLifecycle);
    dbRun.fire("unprotect");
    dbRun.fire("gate");
    dbRun.fire("nothing_to_empty", database);
    dbRun.fire("delete");
    assert.equal(dbRun.state, "deleted");
  });

  it("refuses to empty before the delete was read and gated, naming the state", () => {
    const run = phase(resourceDestroyLifecycle);
    run.fire("unprotect");
    assert.throws(() => run.fire("empty", bucket), {
      message:
        /resource_destroy: empty is not legal in unprotected \(no-transition\)/,
    });
    assert.equal(run.state, "unprotected");
  });

  it("refuses to delete a resource that was not emptied", () => {
    const run = phase(resourceDestroyLifecycle);
    run.fire("unprotect");
    run.fire("gate");
    assert.throws(() => run.fire("delete"), {
      message:
        /resource_destroy: delete is not legal in gated \(no-transition\)/,
    });
  });
});
