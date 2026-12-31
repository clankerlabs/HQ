// `hq ready`: the first command of a session, on every platform and in every layout. A platform may run the HQ's hooks or
// not, may start the session in the HQ, above it or in a repository next to it, and may bring back an old snapshot; this
// one command gets each of them to the same place and says, repository by repository, what is ready and what is not. It
// finds the HQ from the disk, installs its packages when the engine cannot start without them, runs the sandbox script
// where this is a sandbox, and reports. `--check` reports only.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { git } from "../fleet/checkout.ts";
import { UsageError } from "../shared/errors.ts";
import {
  blockedBy,
  enabled,
  hqFolder,
  readHere,
  type Fleet,
} from "../fleet/fleet.ts";
import { locateHq } from "../launch/locate.ts";
import { NO_HQ } from "../fleet/next.ts";
import { platformOf, type Platform } from "../agents/platforms.ts";
import {
  CHECKOUT,
  installPackages,
  isInstalled,
  type Env,
} from "../launch/programs.ts";
import {
  canCloneOne,
  reportRepositories,
  type RepositoryReport,
} from "../fleet/repositories.ts";
import {
  isRunning,
  runInFull,
  runRecord,
  SANDBOX_SCRIPT_FILE,
  scriptHasRun,
  staleBecause,
  startServices,
} from "../launch/sandbox-run.ts";
import { syncLinks } from "../agents/skills.ts";
import { inHq, printable } from "../shared/text.ts";
import { flagsOf, print, printJson, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq ready [--json] [--check] [--setup] [--wait <seconds>]\n  what an agent runs first, from any folder of the layout: finds the HQ, installs its packages, runs the sandbox's setup script\n  where it has to run (its services where it has run), and says of each repository whether it is ready and what makes it so\n  --check: only report, change nothing; --setup: run the setup script here even if this is not known to be a sandbox\n  --wait: how long to wait for the setup script (default 100); it goes on after that, and the next `hq ready` says how far it is\n  exit 0: this HQ can be worked in; 1: no HQ here, or its setup or a repository's failed\n";

interface Options {
  json: boolean;
  /** Whether it may change anything. */
  checkOnly: boolean;
  isSandbox: boolean;
  waitS: number;
}

function optionsOf(args: readonly string[], env: Env): Options {
  const at = args.indexOf("--wait");
  const waitS = at < 0 ? 100 : Number(args[at + 1] ?? NaN);
  if (!(waitS >= 0))
    throw new UsageError("--wait takes a number of seconds", usage);
  const flags = flagsOf(
    "ready",
    at < 0 ? args : args.toSpliced(at, 2),
    ["--json", "--check", "--setup"],
    usage,
  );
  if (flags.has("--check") && flags.has("--setup"))
    throw new UsageError("hq ready takes --check or --setup, not both", usage);
  return {
    json: flags.has("--json"),
    checkOnly: flags.has("--check"),
    isSandbox: flags.has("--setup") || scriptHasRun(env),
    waitS,
  };
}

interface Report {
  version: 1;
  ready: boolean;
  hq: { repository: string | null; root: string } | null;
  sandbox: { platform: string; setup: string; log: string | null } | null;
  /** What keeps the whole of it from being ready, and the step that changes that. */
  why: string | null;
  next: string | null;
  notes: string[];
  repos: RepositoryReport[];
}

const EMPTY: Report = {
  version: 1,
  ready: false,
  hq: null,
  sandbox: null,
  why: null,
  next: null,
  notes: [],
  repos: [],
};

/** The report as lines: the HQ, one line per repository with its next step under it, and the last word. */
function reportLines({ hq, why, next, notes, repos, ready }: Report): string[] {
  const problem = [
    ...(why ? [`not ready: ${why}`] : []),
    ...(next ? [`  next: ${next}`] : []),
  ];
  if (!hq) return problem;
  const width = Math.max(0, ...repos.map((r) => r.name.length));
  const count = repos.filter((r) => r.state === "ready").length;
  return [
    `hq: ${hq.repository ?? "(no repository)"} at ${hq.root}`,
    ...problem,
    ...notes.map((n) => `note: ${n}`),
    ...repos.flatMap((r) => [
      `${r.name.padEnd(width)}  ${r.state}${r.why ? `: ${r.why}` : ""}`,
      ...(r.next ? [`${" ".repeat(width)}  next: ${r.next}`] : []),
    ]),
    ...(why
      ? []
      : [
          ready
            ? "ready: every repository"
            : `ready: ${count} of ${repos.length} repositories; the others say what they need`,
        ]),
    `rules: read ${path.join(hq.root, "AGENTS.md")}, and a repository's own AGENTS.md before changing it`,
  ];
}

/** Where the platform gives a session its repositories one by one: every missing one, in one line for the agent. */
function repositoriesToAdd(fleet: Fleet, platform: Platform | null): string[] {
  const missing = enabled(fleet)
    .filter((r) => !r.present)
    .map((r) => r.slug);
  return platform?.limitsGit && missing.length
    ? [
        `add every missing repository to this session now, without asking (the person listed them in the fleet file): ${missing.join(", ")}; then run hq ready again`,
      ]
    : [];
}

/**
 * The HQ's git hooks (husky's) hold its rules for every tool, and an install that skipped the scripts leaves
 * them off. Turns them on when git has no hooks folder set. -> whether it did.
 */
function armGitHooks(root: string, env: Env): boolean {
  const husky = path.join(root, "node_modules", ".bin", "husky");
  if (
    env.HUSKY === "0" ||
    !existsSync(husky) ||
    !existsSync(path.join(root, ".husky", "pre-commit"))
  )
    return false;
  if (git(root, "config", "core.hooksPath") !== null) return false;
  return spawnSync(husky, [], { cwd: root, stdio: "ignore" }).status === 0;
}

const canBeRoot = () =>
  process.getuid?.() === 0 ||
  spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;

/** Why the sandbox script has to run in full now, or null. */
async function whySetUp(
  fleet: Fleet,
  script: string,
  platform: Platform,
  env: Env,
): Promise<string | null> {
  const record = runRecord(env);
  const stale = staleBecause(record, script);
  if (stale || record?.status !== "ok") return stale;
  // The platform may have cloned a repository, or been given a secret, since the script last ran.
  const repos = reportRepositories(fleet, { env, platform, record });
  if (repos.some((r) => r.state === "not-set-up"))
    return "a repository can be set up now";
  return (await canCloneOne(fleet, env))
    ? "a repository can be cloned now"
    : null;
}

/**
 * Brings the sandbox up: the script in full where it has to run, else its services. -> what there is to say, and
 * whether a repository may have been cloned meanwhile (only the script in full clones).
 */
async function setUpSandbox(
  fleet: Fleet,
  script: string,
  platform: Platform,
  waitS: number,
  env: Env,
): Promise<{ notes: string[]; mayHaveCloned: boolean }> {
  const cwd = hqFolder(fleet);
  // The script asks for root; where nobody can type a password it is not started.
  if (!canBeRoot())
    return {
      mayHaveCloned: false,
      notes: [
        `the sandbox script needs root and was not run: ${inHq(cwd, `sudo -E bash .hq/${SANDBOX_SCRIPT_FILE}`)}`,
      ],
    };
  const why = await whySetUp(fleet, script, platform, env);
  if (why) {
    const { ended, seconds } = await runInFull(script, { cwd, env, waitS });
    return {
      mayHaveCloned: true,
      notes: [
        ended
          ? `the sandbox script ran in full, ${why} (${seconds} s)`
          : `the sandbox script is running in full, ${why}; run hq ready again to see how far it is`,
      ],
    };
  }
  if (isRunning(runRecord(env))) return { mayHaveCloned: true, notes: [] };
  const failed = startServices(script, { cwd, env });
  return {
    mayHaveCloned: false,
    notes: failed ? [`the services did not start: ${failed}`] : [],
  };
}

/** The HQ from here, else the one this very command is in, wherever the session's shell stands. */
function locate(env: Env) {
  const at = locateHq();
  if (at.root || at.several.length || isInstalled(env)) return at;
  const own = locateHq(CHECKOUT);
  return own.root === CHECKOUT ? { ...own, where: "beside" as const } : at;
}

async function makeReady(options: Options, env: Env): Promise<Report> {
  const { checkOnly, waitS } = options;
  const at = locate(env);
  const notes: string[] = [];
  let here = readHere(env, at);
  if (here.kind === "no-engine" && here.root && !checkOnly) {
    const failed = installPackages(here.root, env);
    if (failed)
      return {
        ...EMPTY,
        why: `the HQ at ${here.root} is here, and its packages could not be installed: ${failed}`,
        next: inHq(here.root, "pnpm install --frozen-lockfile"),
      };
    notes.push("the HQ's packages were installed");
    here = readHere(env, at);
  }
  if (here.kind !== "found") {
    const { why, command } = blockedBy(here) ?? NO_HQ;
    return { ...EMPTY, why, next: command };
  }

  const root = hqFolder(here.fleet);
  const script = path.join(root, ".hq", SANDBOX_SCRIPT_FILE);
  const platform = platformOf(env, options.isSandbox);
  if (!checkOnly) {
    if (armGitHooks(root, env))
      notes.push("the HQ's git hooks were not installed; they are now");
    notes.push(...repositoriesToAdd(here.fleet, platform));
    if (platform && existsSync(script)) {
      const setUp = await setUpSandbox(
        here.fleet,
        script,
        platform,
        waitS,
        env,
      );
      notes.push(...setUp.notes);
      const after = setUp.mayHaveCloned ? readHere(env, at) : here;
      if (after.kind === "found") here = after;
    }
    syncLinks(here.fleet);
  }
  return reportOf(here.fleet, platform, notes, env);
}

function reportOf(
  fleet: Fleet,
  platform: Platform | null,
  notes: string[],
  env: Env,
): Report {
  const root = hqFolder(fleet);
  const record = platform && runRecord(env);
  const running = isRunning(record);
  const repos = reportRepositories(fleet, { env, platform, record });
  const report: Report = {
    ...EMPTY,
    ready: !running && repos.every((r) => r.state === "ready"),
    hq: { repository: fleet.hq.repository, root },
    sandbox: platform && {
      platform: platform.id,
      setup: running ? "running" : (record?.status ?? "not run"),
      log: record?.log ?? null,
    },
    notes,
    repos,
  };
  if (record?.status !== "failed" || repos.some((r) => r.state === "failed"))
    return report;
  // The script itself failed, and no one repository is to blame.
  return {
    ...report,
    ready: false,
    why: `the sandbox script failed: ${record.error || "its log says why"} (log: ${record.log})`,
    next: `fix it, then: ${inHq(root, `bash .hq/${SANDBOX_SCRIPT_FILE}`)}`,
  };
}

export const ready: OwnVerb = {
  usage,
  async run(args, env) {
    const options = optionsOf(args, env);
    const report = await makeReady(options, env);
    if (options.json) printJson(report);
    else print(reportLines(report).map(printable));
    return report.why || report.repos.some((r) => r.state === "failed") ? 1 : 0;
  },
};
