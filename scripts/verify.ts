#!/usr/bin/env node
// The agent's verification: what must be true of a change BEFORE it goes to `main`.
//
//   pnpm run verify                  # the checks this change needs, against origin/main
//   pnpm run verify --all         # every package, whatever changed
//   pnpm run verify --base <ref>  # compare with another ref
//   pnpm run verify --plan        # print what would run, run nothing
//
// WHY THIS EXISTS: a branch does not wait for CI. The author -- usually an agent -- verifies locally,
// where the feedback is seconds not minutes and a failure is fixed before
// anything leaves the machine, and pushes to `main`. CI then runs on `main` as
// the gate a DEPLOY waits for (deploy.yml): it repeats these checks in a clean
// environment and adds what a laptop or a sandbox cannot do (the docker smokes,
// the browser tests, the real runner). So this script is the SAME commands CI
// runs for the same paths, in the same order, and prints what it left to CI.
//
// Dependency-free (node:), so it runs before anything is installed.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cacheAddress, cacheAnswers, clientEnv } from "./check-cache.ts";

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), "..");
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const value = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

// The temporary folder of this run. Every check runs with TMPDIR pointing at it, so what a test
// makes with `mkdtemp` lands in ONE folder that is removed when the run ends, instead of piling up
// in the system's (a full run makes hundreds of thousands, and a small disk allowance fills in a
// few runs). A run that was killed leaves its folder; the next run removes those whose process is gone.
let SCRATCH: string | undefined;
const SCRATCH_PREFIX = "hq-verify-";
function sweepStaleScratch() {
  // Best effort: a folder whose process is gone AND that nothing has touched for an hour. A pid
  // alone is not proof: two containers that share a temporary folder have pid spaces of their own.
  let names;
  try {
    names = fs.readdirSync(os.tmpdir());
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^hq-verify-(\d+)-/.exec(name);
    if (!m) continue;
    const dir = path.join(os.tmpdir(), name);
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue;
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < 60 * 60 * 1000) continue;
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* gone already, or not ours to remove */
      }
    }
  }
}

type Command = [cmd: string, argv: string[], dir?: string];
type Step = {
  name: string;
  /** Each command: the program, its arguments, and the folder it runs in (the root without one). */
  cmds: Command[];
  run: boolean;
  /** The folders it needs. */
  dirs?: string[];
  env?: Record<string, string>;
  /** The check of the check cache that covers this step (scripts/checks/<name>.sh). */
  check?: string;
  /** Of those, the ones git tracks and this tree misses, and the ones that are not part of it. */
  broken: string[];
  absent: string[];
};

function run(
  cmd: string,
  argv: string[],
  cwd = ROOT,
  quiet = false,
  env: Record<string, string> = {},
) {
  return spawnSync(cmd, argv, {
    cwd,
    encoding: "utf8",
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    env: {
      ...process.env,
      CI: process.env.CI ?? "1",
      ...(SCRATCH ? { TMPDIR: SCRATCH } : {}),
      ...env,
    },
  });
}
const out = (cmd: string, argv: string[]) =>
  run(cmd, argv, ROOT, true).stdout?.trim() ?? "";

/** Files this change touches: committed since `base`, staged, unstaged and untracked. */
export function changedFiles(base: string) {
  const ok =
    run("git", ["rev-parse", "--verify", "--quiet", base], ROOT, true)
      .status === 0;
  if (!ok) return null;
  const lines = [
    ...out("git", ["diff", "--name-only", `${base}...HEAD`]).split("\n"),
    ...out("git", ["diff", "--name-only", "HEAD"]).split("\n"),
    ...out("git", ["ls-files", "--others", "--exclude-standard"]).split("\n"),
  ].filter(Boolean);
  return [...new Set(lines)];
}

const under = (files: string[], ...prefixes: string[]) =>
  files.some((f) => prefixes.some((p) => f === p || f.startsWith(p)));

/**
 * Whether git tracks anything under `dir` of the tree at `root`. A folder that is tracked and missing
 * from disk is a broken checkout, not a tree without that part: its step fails, it is never skipped.
 * When git cannot answer (not installed, a refused repository, a damaged index) in a tree that has a
 * `.git` entry, the folder counts as tracked: only a tree that is not a git work tree at all may skip.
 */
function tracked(root: string, dir: string) {
  const r = spawnSync("git", ["ls-files", "--", dir], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.error || r.status !== 0) return fs.existsSync(path.join(root, ".git"));
  return r.stdout.trim() !== "";
}

/**
 * The plan: every step, whether this change needs it, and why.
 *
 * A step names the folders it runs in (`dirs`). Not every tree has every folder: the published copy of
 * this repository carries no site app. A step with a folder that is not there
 * does not run, and the output says which folder is missing (`absent`). That is the ONLY way a step is
 * left out without a path gate, and it cannot happen to a folder this repository tracks (`broken`).
 */
export function plan(files: string[] | null, all: boolean, root = ROOT) {
  const need = (pred: (files: string[]) => boolean) =>
    all || files === null || pred(files);
  const hasModules = (dir: string) =>
    fs.existsSync(path.join(root, dir, "node_modules"));
  const withInstall = (dir: string, cmd: Command): Command[] =>
    hasModules(dir)
      ? [cmd]
      : [["pnpm", ["install", "--frozen-lockfile"], dir], cmd];
  const steps: Omit<Step, "broken" | "absent">[] = [
    {
      name: "lockfiles resolve to the public registry",
      cmds: [["pnpm", ["run", "check:lockfile"]]],
      run: true,
    },
    {
      // `pnpm audit` over the root and the three units, and the pinned images, against scripts/audit-allow.json;
      // a registry that cannot be reached is a warning here (the push is not blocked by
      // a train without a network), CI asks again.
      name: "dependency advisories (packages and pinned images, with the allow-list)",
      cmds: [["node", ["scripts/audit.ts", "--allow-offline"]]],
      run: true,
    },
    { name: "lint", cmds: [["pnpm", ["run", "lint"]]], run: true },
    {
      // varlock looks for the VALUE of every credential `.env.schema` names that is set in this shell (a
      // developer's own, or a runner's) in the files of the tree: none present means nothing to find, a leak fails.
      name: "no shell credential in the tree (varlock scan)",
      cmds: [["pnpm", ["run", "scan:secrets"]]],
      run: true,
    },
    {
      // The dependency gate of the standard's pinned `knip`: nothing unused, unlisted or without an install.
      name: "dependencies, dead files and exports (knip)",
      cmds: [["pnpm", ["run", "knip"]]],
      run: true,
    },
    {
      // CI's leak gate over the public copy, exported for a made-up owner. It reads the last COMMIT:
      // commit first, or a leak in the working tree is only found by the push.
      name: "public copy leak gate (the last commit)",
      cmds: [
        [
          "node",
          [
            "packages/orchestrator/src/replicator/export.ts",
            ...["--rev", "HEAD", "--tag", "v0.0.0", "--owner", "acme"],
            ...["--api-origin", "https://api.example.com"],
            ...["--out", path.join(SCRATCH ?? os.tmpdir(), "public-copy")],
          ],
        ],
        [
          "node",
          [
            "packages/orchestrator/src/replicator/check.ts",
            path.join(SCRATCH ?? os.tmpdir(), "public-copy"),
            ...["--source", "."],
          ],
        ],
      ],
      // Only the source publishes a copy, so only it has the files that go into one.
      dirs: ["replicas/hq"],
      run: true,
    },
    { name: "format", cmds: [["pnpm", ["run", "check:format"]]], run: true },
    { name: "typecheck", cmds: [["pnpm", ["run", "check:types"]]], run: true },
    {
      name: "schemas match their zod source",
      cmds: [["pnpm", ["run", "check:schema"]]],
      run: true,
    },
    {
      name: "tests (root workspaces)",
      check: "root",
      cmds: [
        ["pnpm", ["test"]],
        ["pnpm", ["run", "test:net"]],
      ],
      run: true,
    },
    {
      name: "gateway tests",
      check: "gateway",
      cmds: withInstall("apps/gateway", [
        "pnpm",
        ["run", "knip"],
        "apps/gateway",
      ]).concat([
        ["pnpm", ["run", "check:types"], "apps/gateway"],
        ["pnpm", ["test"], "apps/gateway"],
        [
          "node",
          ["--test", "--test-concurrency=4", "test/**/*.test.ts"],
          "packages/coordinator",
        ],
      ]),
      // Its suite also boots the web app's own worker and header rules
      // (apps/client/pages) when the server serves the app, and runs the
      // coordinator client (packages/coordinator) against the server.
      dirs: ["apps/gateway", "packages/coordinator"],
      run: need((f) =>
        under(
          f,
          "apps/gateway/",
          "packages/coordinator/",
          "apps/client/pages/",
        ),
      ),
    },
    {
      // `hq` (packages/hq) routes to the coordinator and the engine: plain node, no install.
      name: "hq tests",
      cmds: [
        [
          "node",
          ["--test", "--test-concurrency=4", "test/**/*.test.ts"],
          "packages/hq",
        ],
      ],
      dirs: ["packages/hq"],
      run: need((f) =>
        under(
          f,
          "packages/hq/",
          "packages/coordinator/bin/",
          "packages/orchestrator/bin/",
        ),
      ),
    },
    {
      name: "client types, unit tests and build",
      cmds: withInstall("apps/client", [
        "pnpm",
        ["run", "knip"],
        "apps/client",
      ]).concat([
        ["pnpm", ["run", "check:types"], "apps/client"],
        ["pnpm", ["test"], "apps/client"],
        ["pnpm", ["run", "build"], "apps/client"],
      ]),
      dirs: ["apps/client"],
      run: need((f) => under(f, "apps/client/")),
    },
    {
      // The landing page app: a tree without its folder skips the step and says so.
      name: "landing page types, build and tests",
      cmds: withInstall("apps/hqrepo", [
        "pnpm",
        ["run", "knip"],
        "apps/hqrepo",
      ]).concat([["pnpm", ["run", "verify"], "apps/hqrepo"]]),
      dirs: ["apps/hqrepo"],
      run: need((f) => under(f, "apps/hqrepo/")),
    },
    {
      // No path gate, as in ci.yml: the site is built from apps/site/ AND every
      // markdown file of the tree, and the build is seconds.
      name: "site build and prose check",
      cmds: withInstall("apps/site", [
        "pnpm",
        ["run", "knip"],
        "apps/site",
      ]).concat([["pnpm", ["run", "verify"], "apps/site"]]),
      dirs: ["apps/site"],
      env: {
        STATIC_SITE_ENV: "preview",
        STATIC_SITE_BASE_URL: "https://verify.example.pages.dev",
        STATIC_SITE_APP_ORIGIN: "https://app.example.com",
      },
      run: true,
    },
  ];
  return steps.map((step) => {
    const missing = (step.dirs ?? []).filter(
      (dir) => !fs.existsSync(path.join(root, dir)),
    );
    const broken = missing.filter((dir) => tracked(root, dir));
    const absent = missing.filter((dir) => !broken.includes(dir));
    const run = step.run && (broken.length > 0 || absent.length === 0);
    return { ...step, broken, absent, run };
  });
}

/** What only CI can do, and the paths that make it matter (mirrors ci.yml's `changes` job). */
const LEFT_TO_CI = [
  {
    name: "docker smokes (base image, gateway image, secrets, egress, object store)",
    paths: [
      "images/",
      "packages/orchestrator/host/",
      "apps/gateway/",
      "packages/coordinator/",
      // The gateway image carries the web app's build.
      "apps/client/",
      ".dockerignore",
      "packages/orchestrator/src/container/",
      "packages/orchestrator/src/host/",
    ],
  },
  {
    name: "browser tests (two people, a pod agent, a real gateway)",
    paths: ["apps/client/", "apps/gateway/", "packages/coordinator/"],
  },
];

function main() {
  // What no run of this script covers, for `hq status --brief` to say in a sandbox.
  if (flag("--left-to-ci")) {
    for (const l of LEFT_TO_CI) console.log(l.name);
    return 0;
  }
  if (flag("--plan")) return verify();
  sweepStaleScratch();
  const scratch = fs.mkdtempSync(
    path.join(os.tmpdir(), `${SCRATCH_PREFIX}${process.pid}-`),
  );
  SCRATCH = scratch;
  try {
    return verify();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The settings under which this run's results are saved in the check cache (docs/check-cache.md), or why
 * they are not. What is saved is the check of the last COMMIT, so a tree with other changes saves nothing.
 */
function savesResults(): { env: Record<string, string> } | { not: string } {
  const address = cacheAddress(ROOT);
  if (!address) return { not: "" };
  if (out("git", ["status", "--porcelain"]) !== "")
    return { not: "there are changes that are not committed" };
  // A sandbox platform holds the key and puts it in the request itself, over this one.
  const token = process.env.TURBO_TOKEN ?? "held-by-the-platform";
  return cacheAnswers(address, token)
    ? { env: clientEnv(address, token) }
    : { not: `${address} does not answer, or refuses the key` };
}

/** The exit status of scripts/checks/like-github.sh where it cannot make the pipeline's surroundings. */
const CANNOT_SAVE = 75;

function verify() {
  const base = value("--base") ?? "origin/main";
  const all = flag("--all");
  const files = all ? null : changedFiles(base);
  if (files === null && !all)
    console.log(`verify: ${base} is not known here -- running every package`);
  const steps = plan(files, all);
  console.log(
    `verify: ${files === null ? "all packages" : `${files.length} changed file(s) against ${base}`}` +
      `\n  ${steps
        .filter((s) => s.run)
        .map((s) => s.name)
        .join("\n  ")}`,
  );
  const skipped = steps
    .filter((s) => !s.run && s.absent.length === 0)
    .map((s) => s.name);
  if (skipped.length)
    console.log(`  (not needed by this change: ${skipped.join("; ")})`);
  const absent = steps.filter((s) => s.absent.length > 0);
  for (const s of absent)
    console.log(
      `  skipped, ${s.absent.join(" and ")} is not in this tree: ${s.name}`,
    );
  if (flag("--plan")) return 0;
  const saves = savesResults();
  if ("env" in saves)
    console.log(
      "  (the tests run as the pipeline runs them, and what passes is saved for it)",
    );
  else if (saves.not)
    console.log(`  (check cache: nothing is saved, ${saves.not})`);

  const results: { name: string; ok: boolean; s: string }[] = [];
  for (const step of steps.filter((s) => s.run)) {
    const t0 = Date.now();
    console.log(`\n── ${step.name}`);
    let status = 0;
    if (step.broken.length > 0) {
      console.log(
        `${step.broken.join(" and ")} is tracked by git and missing from the working tree: restore it (git checkout -- ${step.broken[0]}), this step is not skipped`,
      );
      status = 1;
    }
    let cmds = status === 0 ? step.cmds : [];
    if (status === 0 && step.check && "env" in saves) {
      const script = `scripts/checks/like-github.sh`;
      const r = run("bash", [script, step.check], ROOT, false, saves.env);
      if (r.status !== CANNOT_SAVE) {
        cmds = [];
        status = r.status ?? 1;
      }
    }
    for (const [cmd, argv, dir] of cmds) {
      const r = run(
        cmd,
        argv,
        dir ? path.join(ROOT, dir) : ROOT,
        false,
        step.env,
      );
      if (r.status !== 0) {
        status = r.status ?? 1;
        break;
      }
    }
    results.push({
      name: step.name,
      ok: status === 0,
      s: ((Date.now() - t0) / 1000).toFixed(0),
    });
    if (status !== 0 && !flag("--keep-going")) break;
  }

  console.log("\nverify summary");
  for (const r of results)
    console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${r.name} (${r.s}s)`);
  for (const s of absent)
    console.log(`  skip  ${s.name} (${s.absent.join(" and ")} is not here)`);
  const failed = results.some((r) => !r.ok);
  if (!failed && files !== null) {
    const left = LEFT_TO_CI.filter((l) => under(files, ...l.paths));
    if (left.length)
      console.log(
        `\nleft to CI on main (this change touches their paths; not runnable here): ${left.map((l) => l.name).join("; ")}.\n` +
          "The deploy's CI of the same commit runs them and is the gate; dispatching ci.yml on a branch first repeats it (a full pass is minutes of the monthly allowance), so do it only to reproduce a red run.",
      );
  }
  console.log(failed ? "\nverify: FAILED -- do not push" : "\nverify: passed");
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === HERE)
  process.exit(main());
