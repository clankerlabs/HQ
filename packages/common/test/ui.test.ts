import * as path from "node:path";
import { spawnSync } from "node:child_process";

/** The web kit is TSX: its suite bundles it with esbuild and runs under `node --test` (`ui.test.mjs`). */
it("the ui suite passes under node --test", () => {
  const r = spawnSync(
    process.execPath,
    ["--test", path.join(__dirname, "ui.test.mjs")],
    { encoding: "utf8", cwd: path.resolve(__dirname, "..") },
  );
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  expect(r.stdout).toMatch(/# fail 0/);
}, 120_000);
