import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * `pnpm run verify` (scripts/verify.mjs) in a tree that lacks a folder.
 *
 * The published copy of this repository carries no site app, and its pre-push hook
 * runs the same script. A step whose folder is not in the tree is skipped and the output names the folder.
 * That is the only skip without a path gate: a folder git tracks and the working tree lost fails its step.
 *
 * The script is EXECUTED in a scratch tree, with stand-ins for `pnpm` and `node` that record each call
 * and the folder it ran in.
 */
const ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "verify.mjs");

/** Every folder a step of the script runs in. */
const FOLDERS = [
  "apps/gateway",
  "packages/coordinator",
  "packages/hq",
  "packages/orchestrator/deploy",
  "apps/client",
  "apps/hqrepo",
  "apps/site",
];

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

/**
 * A scratch tree with the script and the given folders. `commit` makes it a git repository that tracks
 * them; `remove` then deletes folders from the working tree only.
 */
function tree(opts: {
  folders: string[];
  commit?: boolean;
  remove?: string[];
}) {
  const top = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "verify-absent-")),
  );
  scratch.push(top);
  const root = path.join(top, "tree");
  const bin = path.join(top, "bin");
  const log = path.join(top, "calls.log");
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync(SCRIPT, path.join(root, "scripts", "verify.mjs"));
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
      [path.join(root, "scripts", "verify.mjs"), "--all", ...args],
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
    expect(r.stdout).not.toMatch(/skipped|skip {2}/);
    expect(r.status).toBe(0);
    for (const folder of FOLDERS)
      expect({
        folder,
        ran: r.calls.some((c) => c.startsWith(`${folder}: `)),
      }).toEqual({ folder, ran: true });
    expect(r.calls).toContain("apps/site: pnpm run verify");
  });

  it.each([
    ["a folder that is not a git repository (a downloaded copy)", false],
    ["a clone that does not track them (the published copy)", true],
  ])(
    "without apps/site the run passes and says what it skipped: %s",
    (_name, commit) => {
      const t = tree({ folders: COPY_FOLDERS, commit });
      const planned = t.verify("--plan");
      expect(planned.status).toBe(0);
      expect(planned.calls).toEqual([]);
      const r = t.verify();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("verify: passed");
      for (const out of [planned.stdout, r.stdout]) {
        expect(out).toContain(
          "skipped, apps/site is not in this tree: site build and prose check",
        );
      }
      // The summary names them too, so a skip is never read as a pass.
      expect(r.stdout).toMatch(
        /skip {2}site build and prose check \(apps\/site is not here\)/,
      );
      // Nothing ran in a folder that is not there, and nothing else was left out.
      expect(r.calls.filter((c) => /^apps\/site/.test(c))).toEqual([]);
      expect(r.calls).toEqual(
        expect.arrayContaining([
          ".: pnpm run lint",
          ".: pnpm run knip",
          ".: pnpm run check:format",
          ".: pnpm run typecheck",
          ".: pnpm run schema:check",
          ".: pnpm test --ci",
          "apps/gateway: pnpm run check:types",
          "apps/gateway: pnpm test",
          "packages/coordinator: node --test --test-concurrency=4 test/**/*.test.mjs",
          "packages/hq: node --test --test-concurrency=4 test/**/*.test.mjs",
          "packages/orchestrator/deploy: node --test",
          "apps/client: pnpm test",
          "apps/client: pnpm run build",
        ]),
      );
    },
  );

  it("a folder git tracks and the working tree lost is a failure, never a skip", () => {
    const t = tree({
      folders: SOURCE_FOLDERS,
      commit: true,
      remove: ["apps/site"],
    });
    const planned = t.verify("--plan");
    expect(planned.stdout).not.toMatch(/skipped/);
    expect(planned.stdout).toMatch(/^ {2}site build and prose check$/m);
    const r = t.verify("--keep-going");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(
      /apps\/site is tracked by git and missing from the working tree/,
    );
    expect(r.stdout).toMatch(/FAIL {2}site build and prose check/);
    expect(r.stdout).not.toMatch(/skip {2}/);
    expect(r.stdout).toContain("verify: FAILED");
  });

  it.each([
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
  ])(
    "a tree with a .git entry never skips a folder when %s",
    (_why, damage) => {
      const t = tree({ folders: COPY_FOLDERS });
      damage(t);
      const r = t.verify("--keep-going");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(
        /apps\/site is tracked by git and missing from the working tree/,
      );
      expect(r.stdout).not.toMatch(/skip {2}/);
    },
  );

  it("in this tree, no step is skipped for a folder that exists or that git tracks", () => {
    const r = spawnSync(process.execPath, [SCRIPT, "--plan", "--all"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const skipped = [
      ...r.stdout.matchAll(/skipped, (.+) is not in this tree: /g),
    ].flatMap((m) => (m[1] ?? "").split(" and "));
    for (const folder of skipped) {
      const ls = spawnSync("git", ["ls-files", "--", folder], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect({
        folder,
        exists: fs.existsSync(path.join(ROOT, folder)),
        tracked: ls.status === 0 && ls.stdout.trim() !== "",
      }).toEqual({ folder, exists: false, tracked: false });
    }
    // Every folder that is here has its step in the plan.
    for (const folder of FOLDERS.filter((f) =>
      fs.existsSync(path.join(ROOT, f)),
    ))
      expect(skipped).not.toContain(folder);
  });
});
