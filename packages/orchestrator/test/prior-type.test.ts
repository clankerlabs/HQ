import { withPriorType } from "../src/components/prior-type.js";

describe("withPriorType", () => {
  it("names the type a component had before the engine's present name, so a stack's state keeps its resources", () => {
    const o = withPriorType("Postgres", { protect: true });
    expect(o.protect).toBe(true);
    expect(o.aliases).toEqual([{ type: "repl" + "icator:index:Postgres" }]);
  });

  it("keeps the aliases a caller already gave", () => {
    const o = withPriorType("Bucket", { aliases: [{ name: "old" }] });
    expect(o.aliases).toHaveLength(2);
    expect(o.aliases?.[0]).toEqual({ name: "old" });
  });
});
