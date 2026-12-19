import { assertRuntimeBuilt, runtimeOf } from "../src/runtime/index.js";
import type { HostSpec } from "../src/schema/host.js";

const RUNTIMES: HostSpec["runtime"][] = ["compose", "kubernetes", "in-place"];

describe("whether a runtime is built, and why not", () => {
  it.each(RUNTIMES)(
    "%s: built exactly when it has no reason, and a reason when it is not",
    (runtime) => {
      const r = runtimeOf({ runtime });
      if (r.built) expect(r.notBuilt).toBeUndefined();
      else expect(r.notBuilt).toMatch(/\S/);
    },
  );

  it("a verb that meets a runtime that is not built is refused with that runtime's reason, naming the host", () => {
    for (const runtime of RUNTIMES) {
      const r = runtimeOf({ runtime });
      const spec = { id: "box", runtime };
      if (r.built) expect(() => assertRuntimeBuilt(spec)).not.toThrow();
      else
        expect(() => assertRuntimeBuilt(spec)).toThrow(
          `host box: ${r.notBuilt}`,
        );
    }
  });

  it("what a runtime that is not built is asked for answers with the same reason, not a second one", () => {
    const spec = { id: "box", runtime: "in-place" } as HostSpec;
    const reason = runtimeOf(spec).notBuilt!;
    expect(() => runtimeOf(spec).gatewayOrigin(spec)).toThrow(
      `host box: ${reason}`,
    );
    expect(() => runtimeOf(spec).gatewayData(spec)).toThrow(
      `host box: ${reason}`,
    );
  });
});
