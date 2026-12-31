// `hq change`: one change that spans repositories, seen as one. For each repository: its branch, its commit,
// how far it is from the trunk, whether that commit is pushed, its pull request and its checks; and whether
// the commits that are here now were tested together.
//
// "Tested together" is only ever written by a run: `hq change test -- <command>` runs the command once, where
// you stand, and records which commit every repository was at. It counts for exactly those commits: one new
// commit, or an uncommitted edit, and `hq change` says which repository moved since.
//
// GitHub is asked through `gh`, with the person's own sign-in; what could not be read is said to be unknown,
// never counted as good.
import { spawn, spawnSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isObject } from "../../../coordinator/src/client/wire.ts";
import { git, readCheckout, type Checkout } from "./checkout.ts";
import type { Repository } from "./fleet.ts";
import type { Env } from "../launch/programs.ts";
import { firstLine, parseJson, plural, readText } from "../shared/text.ts";

/** The checks of a commit on GitHub. */
type Checks =
  | { state: "passed" | "running" | "none"; total: number }
  | { state: "failed"; total: number; failed: string[] }
  | { state: "unknown"; why: string };

interface PullRequest {
  number: number;
  url: string;
  state: string;
}

interface OnGithub {
  /** Null when there is none, or nothing was asked. */
  pr: PullRequest | null;
  /** Null when nothing was asked. */
  checks: Checks | null;
}

interface CheckedOut extends Checkout, OnGithub {
  name: string;
  slug: string;
  dir: string;
  subject: string | null;
  /** Whether a branch of the remote holds the commit. */
  pushed: boolean;
  /** Whether it is part of the change: it holds a commit or an edit its trunk does not. */
  inChange: boolean;
}

/** A repository that is not here. */
interface Absent {
  name: string;
  slug: string;
  commit: null;
  inChange: false;
}

type ChangeRow = CheckedOut | Absent;

/** Whether what is here now was tested together. */
type Tested =
  | { state: "never" }
  | { state: "passed" | "failed"; at: string; command: string }
  /** `moved`: what changed since the newest run. */
  | { state: "moved"; at: string; command: string; moved: string[] };

export interface ChangeReport {
  version: 1;
  repos: ChangeRow[];
  tested: Tested;
}

/** One repository, from its own git; GitHub is not asked. */
export function readRow({
  name,
  slug,
  dir,
  present,
}: Pick<Repository, "name" | "slug" | "dir" | "present">): ChangeRow {
  const checkout = present ? readCheckout(dir) : null;
  if (!checkout) return { name, slug, commit: null, inChange: false };
  return {
    ...checkout,
    name,
    slug,
    dir,
    subject: git(dir, "log", "-1", "--format=%s"),
    pushed: Boolean(git(dir, "branch", "-r", "--contains", checkout.commit)),
    inChange: checkout.ahead !== 0 || checkout.uncommitted !== 0,
    pr: null,
    checks: null,
  };
}

/** What `gh api` answered, or why it did not. */
type Answer = { value: unknown } | { why: string };
type Ask = (route: string) => Answer;

/** Asks GitHub through `gh`. */
export function askGithub(env: Env): Ask {
  let isAbsent = false;
  return (route) => {
    if (isAbsent) return { why: "gh is not installed" };
    const r = spawnSync("gh", ["api", route], { encoding: "utf8", env });
    if (r.error) {
      isAbsent = true;
      return { why: "gh is not installed" };
    }
    if (r.status !== 0)
      return { why: `gh: ${firstLine(r.stderr) || `exit ${r.status}`}` };
    const value = parseJson(r.stdout);
    return value === undefined ? { why: "gh gave no JSON" } : { value };
  };
}

const objects = (value: unknown) =>
  Array.isArray(value) ? value.filter(isObject) : [];

/** GitHub's word on a pushed commit. */
export function readGithub(
  { slug, commit, branch }: Pick<CheckedOut, "slug" | "commit" | "branch">,
  ask: Ask,
): OnGithub {
  const at = `repos/${slug}/commits/${commit}`;
  return {
    pr: pullRequestOf(ask(`${at}/pulls`), commit, branch),
    checks: checksOf(ask(`${at}/check-runs?per_page=100`), ask(`${at}/status`)),
  };
}

function pullRequestOf(
  answer: Answer,
  commit: string,
  branch: string | null,
): PullRequest | null {
  const pulls = objects("value" in answer ? answer.value : null).filter(
    ({ head }) =>
      isObject(head) && (head.ref === branch || head.sha === commit),
  );
  const pull = pulls.find((p) => p.state === "open") ?? pulls[0];
  if (!pull) return null;
  return {
    number: Number(pull.number),
    url: String(pull.html_url),
    state: pull.merged_at
      ? "merged"
      : pull.draft
        ? "draft"
        : String(pull.state),
  };
}

function checksOf(runs: Answer, statuses: Answer): Checks {
  if (!("value" in runs)) return { state: "unknown", why: runs.why };
  if (!isObject(runs.value) || !Array.isArray(runs.value.check_runs))
    return { state: "unknown", why: "no answer" };
  const checkRuns = objects(runs.value.check_runs);
  const seen = [
    ...checkRuns.map((c) => ({
      name: String(c.name),
      state:
        c.status !== "completed"
          ? "running"
          : ["success", "neutral", "skipped"].includes(String(c.conclusion))
            ? "passed"
            : "failed",
    })),
    ...objects(
      "value" in statuses && isObject(statuses.value)
        ? statuses.value.statuses
        : null,
    ).map((s) => ({
      name: String(s.context),
      state:
        s.state === "success"
          ? "passed"
          : s.state === "pending"
            ? "running"
            : "failed",
    })),
  ];
  const total = seen.length;
  const failed = seen.filter((c) => c.state === "failed").map((c) => c.name);
  if (failed.length) return { state: "failed", total, failed };
  if (seen.some((c) => c.state === "running"))
    return { state: "running", total };
  // A page of a hundred is not every check of a commit that has more.
  if (checkRuns.length < Number(runs.value.total_count ?? 0))
    return { state: "unknown", why: "more than a hundred checks" };
  return { state: total ? "passed" : "none", total };
}

/** One run of `hq change test`. */
interface TestRun {
  at: string;
  command: string;
  exit: number;
  /** Not these commits alone: an edit no commit holds, or a commit made while it ran. */
  changedWhileRunning?: string[];
  repos: { name: string; commit: string | null }[];
}
const KEPT_RUNS = 20;

/** Where the runs are recorded, newest last: in the HQ checkout's own git folder, so never in a commit. */
export function testRecord(root: string): string | null {
  const file = git(root, "rev-parse", "--git-path", "hq-change-tests.json");
  return file && path.resolve(root, file);
}

export function readTests(root: string): TestRun[] {
  const file = testRecord(root);
  const record = parseJson(file && readText(file));
  return isObject(record) && Array.isArray(record.runs)
    ? (record.runs as TestRun[])
    : [];
}

/** The newest run whose commits are the ones here now, else what moved since the newest one. */
export function testedTogether(
  repos: readonly ChangeRow[],
  runs: readonly TestRun[],
): Tested {
  const last = runs.at(-1);
  if (!last) return { state: "never" };
  const movedSince = (run: TestRun) =>
    repos
      .filter((r) => {
        if (r.commit === null) return false;
        const then = run.repos.find((x) => x.name === r.name);
        return then?.commit !== r.commit || r.uncommitted !== 0;
      })
      .map((r) => r.name);
  const same = runs.findLast(
    (run) => !run.changedWhileRunning && !movedSince(run).length,
  );
  if (same)
    return {
      state: same.exit === 0 ? "passed" : "failed",
      at: same.at,
      command: same.command,
    };
  return {
    state: "moved",
    at: last.at,
    command: last.command,
    moved: last.changedWhileRunning ?? movedSince(last),
  };
}

/** Runs the command once, here, and records every repository's commit with its exit code in `file`. */
export async function testChange(
  file: string,
  read: () => ChangeRow[],
  [program, ...args]: readonly [string, ...string[]],
  earlier: readonly TestRun[],
  env: Env,
): Promise<{ exit: number; moved: string[] }> {
  const before = read();
  const exit = await new Promise<number>((resolve) => {
    const child = spawn(program, args, { stdio: "inherit", env });
    child.on("error", (e) => {
      process.stderr.write(`error: ${program}: ${e.message}\n`);
      resolve(127);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  const isClean = (r: ChangeRow | undefined) =>
    r?.commit != null && r.uncommitted === 0;
  const moved = read()
    .filter((r) => {
      const was = before.find((b) => b.name === r.name);
      return (
        was?.commit !== r.commit ||
        (r.commit !== null && !(isClean(r) && isClean(was)))
      );
    })
    .map((r) => r.name);
  const run: TestRun = {
    at: new Date().toISOString(),
    command: [program, ...args].join(" "),
    exit,
    ...(moved.length ? { changedWhileRunning: moved } : {}),
    repos: before.map(({ name, commit }) => ({ name, commit })),
  };
  const runs = [...earlier, run].slice(-KEPT_RUNS);
  writeFileSync(
    `${file}.next`,
    `${JSON.stringify({ version: 1, runs }, null, 2)}\n`,
  );
  renameSync(`${file}.next`, file);
  return { exit, moved };
}

function checksText(checks: Checks | null): string {
  if (!checks) return "checks: not asked";
  switch (checks.state) {
    case "failed":
      return `checks: failed (${checks.failed.join(", ")})`;
    case "unknown":
      return `checks: unknown (${checks.why})`;
    case "none":
      return "checks: none on this commit";
    default:
      return `checks: ${checks.state} (${checks.total})`;
  }
}

function testedText(t: Tested): string {
  if (t.state === "never")
    return "tested together: never (hq change test -- <command>)";
  return t.state === "moved"
    ? `tested together: not as it is now; ${t.moved.join(", ")} changed since \`${t.command}\` ran at ${t.at}`
    : `tested together: ${t.state} at these commits (\`${t.command}\`, ${t.at})`;
}

const editsText = (n: number) => `${n} ${plural(n, "file")} not committed`;

const changedRows = (repos: readonly ChangeRow[]) =>
  repos.filter((r): r is CheckedOut => r.inChange);

/** What keeps the change from being done, one line each: nothing it could not read is taken for good. */
export function openEnds({
  repos,
  tested,
}: Pick<ChangeReport, "repos" | "tested">): string[] {
  const part = changedRows(repos);
  const out = part.flatMap((r) => {
    if (r.uncommitted === null)
      return [`${r.name}: git could not say what is not committed`];
    if (r.uncommitted) return [`${r.name}: ${editsText(r.uncommitted)}`];
    if (!r.pushed) return [`${r.name}: ${r.commit.slice(0, 7)} is not pushed`];
    return r.checks?.state === "passed" || r.checks?.state === "none"
      ? []
      : [`${r.name}: ${checksText(r.checks)}`];
  });
  // One repository was tested by its own checks; several have to have been tested as they are now, at once.
  if (part.length > 1 && tested.state !== "passed")
    out.push(testedText(tested));
  return out;
}

export function changeLines({ repos, tested }: ChangeReport): string[] {
  const part = changedRows(repos);
  const width = Math.max(0, ...part.map((r) => r.name.length));
  const lines = part.flatMap((r) => [
    `${r.name.padEnd(width)}  ${r.branch ?? "(no branch)"} ${r.commit.slice(0, 7)} ${r.subject ?? ""}`.trimEnd(),
    `${" ".repeat(width)}  ${whereabouts(r).join("; ")}`,
  ]);
  const still = repos
    .filter((r) => !r.inChange)
    .map((r) => {
      if (r.commit === null) return `${r.name} (not checked out)`;
      return r.behind ? `${r.name} (${r.behind} behind)` : r.name;
    });
  return [
    ...(part.length ? [] : ["no change: every checkout is at its trunk"]),
    ...lines,
    ...(still.length ? [`not in the change: ${still.join(", ")}`] : []),
    ...(part.length ? [testedText(tested)] : []),
  ];
}

/** How far a repository of the change has come. */
function whereabouts(r: CheckedOut): string[] {
  const out = [
    r.trunk
      ? `${r.ahead} ahead, ${r.behind} behind ${r.trunk}`
      : "no trunk to compare with",
  ];
  if (r.uncommitted) out.push(editsText(r.uncommitted));
  if (r.ahead === 0) return out;
  if (!r.pushed) return [...out, "not pushed"];
  return [
    ...out,
    r.pr ? `${r.pr.state} pull request ${r.pr.url}` : "no pull request",
    checksText(r.checks),
  ];
}
