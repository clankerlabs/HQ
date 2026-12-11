import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * `pnpm run verify` (scripts/verify.mjs) and the temporary folders its checks make.
 *
 * A full run makes hundreds of thousands of folders with `mkdtemp`; on a machine with a small disk allowance
 * they filled it within a few runs. The script therefore gives every check ONE folder as its TMPDIR and removes
 * it when the run ends, whether the checks passed or not. A run that was killed leaves its folder, and the next
 * run removes the ones whose process is gone (and only those).
 *
 * The script is EXECUTED in a scratch tree, with a stand-in for `pnpm` and `node` that records the TMPDIR it
 * was given and makes a folder in it, the way a test does.
 */
const SCRIPT = path.resolve(__dirname, "..", "scripts", "verify.mjs");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function run(opts: { failing?: boolean; args?: string[] } = {}) {
  const top = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "verify-tmp-")),
  );
  made.push(top);
  const root = path.join(top, "tree");
  const bin = path.join(top, "bin");
  const temp = path.join(top, "temp");
  const log = path.join(top, "calls.log");
  for (const d of [path.join(root, "scripts"), bin, temp])
    fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(root, "scripts", "verify.mjs"));
  fs.mkdirSync(path.join(root, "apps", "gateway"), { recursive: true });
  fs.writeFileSync(path.join(root, "apps", "gateway", "package.json"), "{}\n");
  for (const tool of ["pnpm", "node"]) {
    const file = path.join(bin, tool);
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho "$TMPDIR" >> "${log}"\nmkdir "$TMPDIR/made-by-a-test-$$"\nexit ${opts.failing ? 1 : 0}\n`,
    );
    fs.chmodSync(file, 0o755);
  }
  // A folder of a run that was killed (its process is gone), one of a run that is alive, and one that is not a run's.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const stale = path.join(temp, `hq-verify-${dead}-abc`);
  const alive = path.join(temp, `hq-verify-${process.pid}-abc`);
  const other = path.join(temp, "something-else");
  for (const d of [stale, alive, other]) fs.mkdirSync(d);
  // Stale means the process is gone and nothing has touched the folder for an hour.
  const long = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, long, long);
  const r = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "verify.mjs"), "--all", ...(opts.args ?? [])],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: temp,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      },
    },
  );
  const given = fs.existsSync(log)
    ? [...new Set(fs.readFileSync(log, "utf8").trim().split("\n"))]
    : [];
  return { r, temp, given, stale, alive, other };
}

describe("pnpm run verify and the temporary folders of its checks", () => {
  it("every check gets one folder of its own as TMPDIR, and it is gone when the run ends", () => {
    const t = run();
    expect(t.r.status).toBe(0);
    expect(t.given).toHaveLength(1);
    expect(path.dirname(t.given[0]!)).toBe(t.temp);
    expect(path.basename(t.given[0]!)).toMatch(/^hq-verify-\d+-/);
    expect(fs.existsSync(t.given[0]!)).toBe(false);
  });

  it("a run whose checks fail removes it too", () => {
    const t = run({ failing: true });
    expect(t.r.status).toBe(1);
    expect(t.given).toHaveLength(1);
    expect(fs.existsSync(t.given[0]!)).toBe(false);
  });

  it("the folder of a run that was killed is removed by the next run; a live run's and any other are left", () => {
    const t = run();
    expect(fs.existsSync(t.stale)).toBe(false);
    expect(fs.existsSync(t.alive)).toBe(true);
    expect(fs.existsSync(t.other)).toBe(true);
  });

  it("a plan makes no folder and runs nothing", () => {
    const t = run({ args: ["--plan"] });
    expect(t.r.status).toBe(0);
    expect(t.given).toEqual([]);
    expect(fs.readdirSync(t.temp).sort()).toEqual(
      [path.basename(t.alive), path.basename(t.stale), "something-else"].sort(),
    );
  });
});
