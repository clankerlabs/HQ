import { spawnSync } from "node:child_process";
import * as path from "node:path";

/**
 * The Antigravity pin's bump script has its own `node --test` file (scripts/bump-antigravity-pin.test.mjs,
 * plain ESM); this runs it with the repository's suites so a push cannot skip it. No network.
 */
describe("scripts/bump-antigravity-pin.mjs", () => {
  it("passes its own tests", () => {
    const root = path.resolve(__dirname, "..");
    const r = spawnSync(
      process.execPath,
      ["--test", "scripts/bump-antigravity-pin.test.mjs"],
      { cwd: root, encoding: "utf8" },
    );
    expect({ status: r.status, out: r.stdout.slice(-400) }).toMatchObject({
      status: 0,
    });
  });
});
