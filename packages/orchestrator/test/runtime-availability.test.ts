import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertRuntimeBuilt, runtimeOf } from "../src/runtime/index.ts";
import type { HostSpec } from "../src/schema/host.ts";

const RUNTIMES: HostSpec["runtime"][] = ["compose", "in-place"];

describe("whether a runtime is built, and why not", () => {
  for (const runtime of RUNTIMES)
    it(`${runtime}: built exactly when it has no reason, and a reason when it is not`, () => {
      const r = runtimeOf({ runtime });
      if (r.built) assert.equal(r.notBuilt, undefined);
      else assert.match(r.notBuilt, /\S/);
    });

  it("a verb that meets a runtime that is not built is refused with that runtime's reason, naming the host", () => {
    for (const runtime of RUNTIMES) {
      const r = runtimeOf({ runtime });
      const spec = { id: "box", runtime };
      if (r.built) assert.doesNotThrow(() => assertRuntimeBuilt(spec));
      else
        assert.throws(
          () => assertRuntimeBuilt(spec),
          (e: Error) => e.message.includes(`host box: ${r.notBuilt}`),
        );
    }
  });

  it("what a runtime that is not built is asked for answers with the same reason, not a second one", () => {
    const spec = { id: "box", runtime: "in-place" } as HostSpec;
    const reason = runtimeOf(spec).notBuilt!;
    assert.throws(
      () => runtimeOf(spec).gatewayOrigin(spec),
      (e: Error) => e.message.includes(`host box: ${reason}`),
    );
  });
});
