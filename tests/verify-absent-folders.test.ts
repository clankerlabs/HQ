import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { git, tempDir } from "@clankerlabs/common/testing";
import { ROOT } from "./helpers/repository.ts";

/**
 * `pnpm run verify` (scripts/verify.ts) in a tree that lacks a folder.
 *
 * The published copy of this repository carries no site app, and its pre-push hook
 * runs the same script. A step whose folder is not in the tree is skipped and the output names the folder.
 * That is the only skip without a path gate: a folder git tracks and the working tree lost fails its step.
 *
 * The script is EXECUTED in a scratch tree, with stand-ins for `pnpm` and `node` that record each call
 * and the folder it ran in.
 */
const SCRIPT = path.join(ROOT, "scripts", "verify.ts");

/** Every folder a step of the script runs in. */
const FOLDERS = [
  "apps/gateway",
  "packages/coordinator",
  "packages/hq",
  "apps/client",
  "apps/hqrepo",
  "apps/site",
];

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A scratch tree with the script and the given folders. `commit` makes it a git repository that tracks
 * them; `remove` then deletes folders from the working tree only.
 */
function tree(opts: {
  folders: string[];
  commit?: boolean;
  remove?: string[];
}) {
  const top = fs.realpathSync(tempDir("verify-absent-"));
  scratch.push(top);
  const root = path.join(top, "tree");
  const bin = path.join(top, "bin");
  const log = path.join(top, "calls.log");
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(bin);
  for (const name of ["verify.ts", "check-cache.ts"])
    fs.copyFileSync(
      path.join(path.dirname(SCRIPT), name),
      path.join(root, "scripts", name),
    );
  for (const folder of opts.folders) {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.writeFileSync(path.join(root, folder, "package.json"), "{}\n");
  }
  for (const tool of ["pnpm", "node"]) {
    const file = path.join(bin, tool);
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho "$(pwd -P) ${tool} $*" >> "${log}"\nexit 0\n`,
    );
    fs.chmodSync(file, 0o755);
  }
  if (opts.commit) {
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      "tree",
    );
  }
  for (const folder of opts.remove ?? [])
    fs.rmSync(path.join(root, folder), { recursive: true });
  const verify = (...args: string[]) => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "verify.ts"), "--all", ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        },
      },
    );
    const calls = fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const [cwd = "", ...cmd] = line.split(" ");
            return `${path.relative(root, cwd) || "."}: ${cmd.join(" ")}`;
          })
      : [];
    return { status: r.status, stdout: r.stdout, calls };
  };
  return { root, bin, verify };
}

/** What only the source of the public copy has: the leak gate step needs it, and runs in the root. */
const SOURCE_FOLDERS = [...FOLDERS, "replicas/hq"];
const COPY_FOLDERS = FOLDERS.filter((f) => f !== "apps/site");

describe("pnpm run verify, in a tree that lacks a folder", () => {
  it("a tree with every folder runs every step, the site's included", () => {
    const t = tree({ folders: SOURCE_FOLDERS });
    const r = t.verify();
    assert.doesNotMatch(r.stdout, /skipped|skip {2}/);
    assert.equal(r.status, 0);
    for (const folder of FOLDERS)
      assert.deepEqual(
        {
          folder,
          ran: r.calls.some((c) => c.startsWith(`${folder}: `)),
        },
        { folder, ran: true },
      );
    assert.ok(r.calls.includes("apps/site: pnpm run verify"));
  });

  for (const [name, commit] of [
    ["a folder that is not a git repository (a downloaded copy)", false],
    ["a clone that does not track them (the published copy)", true],
  ] as [string, boolean][])
    it(`without apps/site the run passes and says what it skipped: ${name}`, () => {
      const t = tree({ folders: COPY_FOLDERS, commit });
      const planned = t.verify("--plan");
      assert.equal(planned.status, 0);
      assert.deepEqual(planned.calls, []);
      const r = t.verify();
      assert.equal(r.status, 0);
      assert.ok(r.stdout.includes("verify: passed"), r.stdout);
      for (const out of [planned.stdout, r.stdout]) {
        assert.ok(
          out.includes(
            "skipped, apps/site is not in this tree: site build and prose check",
          ),
          out,
        );
      }
      // The summary names them too, so a skip is never read as a pass.
      assert.match(
        r.stdout,
        /skip {2}site build and prose check \(apps\/site is not here\)/,
      );
      // Nothing ran in a folder that is not there, and nothing else was left out.
      assert.deepEqual(
        r.calls.filter((c) => /^apps\/site/.test(c)),
        [],
      );
      assert.deepEqual(
        [
          ".: pnpm run lint",
          ".: pnpm run knip",
          ".: pnpm run check:format",
          ".: pnpm run check:types",
          ".: pnpm run check:schema",
          ".: pnpm test",
          "apps/gateway: pnpm run check:types",
          "apps/gateway: pnpm test",
          "packages/coordinator: node --test --test-concurrency=4 test/**/*.test.ts",
          "packages/hq: node --test --test-concurrency=4 test/**/*.test.ts",
          "apps/client: pnpm test",
          "apps/client: pnpm run build",
        ].filter((x) => !r.calls.includes(x)),
        [],
      );
    });

  it("a folder git tracks and the working tree lost is a failure, never a skip", () => {
    const t = tree({
      folders: SOURCE_FOLDERS,
      commit: true,
      remove: ["apps/site"],
    });
    const planned = t.verify("--plan");
    assert.doesNotMatch(planned.stdout, /skipped/);
    assert.match(planned.stdout, /^ {2}site build and prose check$/m);
    const r = t.verify("--keep-going");
    assert.equal(r.status, 1);
    assert.match(
      r.stdout,
      /apps\/site is tracked by git and missing from the working tree/,
    );
    assert.match(r.stdout, /FAIL {2}site build and prose check/);
    assert.doesNotMatch(r.stdout, /skip {2}/);
    assert.ok(r.stdout.includes("verify: FAILED"), r.stdout);
  });

  for (const [why, damage] of [
    [
      "git cannot read the repository",
      (t: { root: string; bin: string }) =>
        fs.mkdirSync(path.join(t.root, ".git")),
    ],
    [
      "git cannot be started",
      (t: { root: string; bin: string }) => {
        fs.mkdirSync(path.join(t.root, ".git"));
        fs.writeFileSync(path.join(t.bin, "git"), "#!/bin/sh\nexit 128\n");
        fs.chmodSync(path.join(t.bin, "git"), 0o755);
      },
    ],
  ] as [string, (t: { root: string; bin: string }) => void][])
    it(`a tree with a .git entry never skips a folder when ${why}`, () => {
      const t = tree({ folders: COPY_FOLDERS });
      damage(t);
      const r = t.verify("--keep-going");
      assert.equal(r.status, 1);
      assert.match(
        r.stdout,
        /apps\/site is tracked by git and missing from the working tree/,
      );
      assert.doesNotMatch(r.stdout, /skip {2}/);
    });

  it("in this tree, no step is skipped for a folder that exists or that git tracks", () => {
    const r = spawnSync(process.execPath, [SCRIPT, "--plan", "--all"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    const skipped = [
      ...r.stdout.matchAll(/skipped, (.+) is not in this tree: /g),
    ].flatMap((m) => (m[1] ?? "").split(" and "));
    for (const folder of skipped) {
      const ls = spawnSync("git", ["ls-files", "--", folder], {
        cwd: ROOT,
        encoding: "utf8",
      });
      assert.deepEqual(
        {
          folder,
          exists: fs.existsSync(path.join(ROOT, folder)),
          tracked: ls.status === 0 && ls.stdout.trim() !== "",
        },
        { folder, exists: false, tracked: false },
      );
    }
    // Every folder that is here has its step in the plan.
    for (const folder of FOLDERS.filter((f) =>
      fs.existsSync(path.join(ROOT, f)),
    ))
      assert.ok(!skipped.includes(folder));
  });
});
