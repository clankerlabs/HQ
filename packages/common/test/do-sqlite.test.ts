import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * The Durable Object SQLite adapter needs Better Auth (ESM-only) and Node's own SQLite, so its
 * suite runs under `node --test` (`do-sqlite.test.mjs`); this runs it from the root one.
 */
it("the do-sqlite suite passes under node --test", () => {
  const r = spawnSync(
    process.execPath,
    ["--test", path.join(__dirname, "do-sqlite.test.mjs")],
    { encoding: "utf8", cwd: path.resolve(__dirname, "..") },
  );
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  expect(r.stdout).toMatch(/# fail 0/);
}, 120_000);
