// `hq change`: one change over several repositories, seen as one (src/fleet/change-report.ts).
import {
  askGithub,
  changeLines,
  openEnds,
  readGithub,
  readRow,
  readTests,
  testChange,
  testedTogether,
  testRecord,
  type ChangeReport,
} from "../fleet/change-report.ts";
import { Failure, UsageError } from "../shared/errors.ts";
import { enabled, hqFolder, readHere, type Fleet } from "../fleet/fleet.ts";
import type { Env } from "../launch/programs.ts";
import { flagsOf, print, printJson, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq change [--json] [--offline]   hq change test -- <command> [args...]   hq change check [--json]\n  one change over several repositories, seen as one: each repository's branch, commit, distance from its trunk, pull request and checks\n  (through gh; --offline asks nothing), and whether the commits that are here were tested together\n  test: run the command once, here, and record which commit every repository was at; it counts for exactly those commits\n  check: whether the work is done, and what is not: a repository of the change with an edit not committed, a commit not pushed or a check that\n  has not passed, or several that were not tested together as they are now; run it before you say that work is finished\n  exit 0; test: the command's own exit code; check: 1 while something is open\n";

function currentFleet(env: Env): Fleet {
  const here = readHere(env);
  if (here.kind !== "found")
    throw new Failure(`hq change needs an HQ: ${here.note}`);
  return here.fleet;
}

function readReport(fleet: Fleet, env: Env, isOffline: boolean): ChangeReport {
  const ask = askGithub(env);
  const repos = enabled(fleet)
    .map(readRow)
    .map((r) =>
      !isOffline && r.inChange && r.pushed && r.ahead !== 0
        ? { ...r, ...readGithub(r, ask) }
        : r,
    );
  const tested = testedTogether(repos, readTests(hqFolder(fleet)));
  return { version: 1, repos, tested };
}

async function test(args: readonly string[], env: Env): Promise<number> {
  const [dashes, program, ...rest] = args;
  if (dashes !== "--" || program === undefined)
    throw new UsageError("hq change test needs a command after `--`", usage);
  const fleet = currentFleet(env);
  const root = hqFolder(fleet);
  const record = testRecord(root);
  if (!record)
    throw new Failure(
      `${root} is not a git checkout: there is nowhere to record which commits were tested`,
    );
  const { exit, moved } = await testChange(
    record,
    () => enabled(fleet).map(readRow),
    [program, ...rest],
    readTests(root),
    env,
  );
  process.stderr.write(
    moved.length
      ? `hq change: not recorded as tested together: ${moved.join(", ")} held an edit no commit has, or moved while it ran\n`
      : `hq change: ${exit === 0 ? "passed" : "failed"}, recorded with every repository's commit\n`,
  );
  return exit;
}

function check(args: readonly string[], env: Env): number {
  const flags = flagsOf("change check", args, ["--json"], usage);
  const report = readReport(currentFleet(env), env, false);
  const open = openEnds(report);
  if (flags.has("--json")) printJson({ ...report, open });
  else
    print([
      ...changeLines(report),
      ...(open.length
        ? ["not done:", ...open.map((o) => `  ${o}`)]
        : ["done: nothing of this change is open"]),
    ]);
  return open.length ? 1 : 0;
}

export const change: OwnVerb = {
  usage,
  run(args, env) {
    if (args[0] === "test") return test(args.slice(1), env);
    if (args[0] === "check") return check(args.slice(1), env);
    const flags = flagsOf("change", args, ["--json", "--offline"], usage);
    const report = readReport(currentFleet(env), env, flags.has("--offline"));
    if (flags.has("--json")) printJson(report);
    else print(changeLines(report));
    return 0;
  },
};
