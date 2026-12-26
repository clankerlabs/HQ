// `hq change`: one change that spans repositories, seen as one. For each repository: its branch, its commit,
// how far it is from the trunk, whether that commit is pushed, its pull request and its checks; and whether
// the commits that are here now were tested together.
//
// "Tested together" is only ever written by a run: `hq change test -- <command>` runs the command once, where
// you stand, and records which commit every repository was at. It counts for exactly those commits: one new
// commit, or an uncommitted edit, and `hq change` says which repository moved since.
//
// Git is read from the disk and changes nothing (no fetch). GitHub is asked through `gh`, with the person's
// own sign-in; what could not be read is said to be unknown, never counted as good.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const KEEP = 20;

const git = (dir, ...args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The runs `hq change test` recorded, newest last: in the HQ checkout's own git folder, so never in a commit. */
export function recordFile(root) {
  const file = git(root, "rev-parse", "--git-path", "hq-change-tests.json");
  return file && path.resolve(root, file);
}

/** One checkout, from its own git: nothing is fetched, so the distance is from the trunk as last fetched. */
export function checkoutOf(repo) {
  const base = { name: repo.name, slug: repo.slug ?? null, dir: repo.dir };
  const commit = git(repo.dir, "rev-parse", "HEAD");
  if (!commit) return { ...base, commit: null };
  const trunk =
    git(repo.dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD") ??
    ["origin/main", "origin/master"].find((b) =>
      git(repo.dir, "rev-parse", "--verify", "--quiet", b),
    ) ??
    null;
  const [behind, ahead] = (
    (trunk &&
      git(
        repo.dir,
        "rev-list",
        "--left-right",
        "--count",
        `${trunk}...HEAD`,
      )) ||
    ""
  )
    .split(/\s+/)
    .map(Number);
  const status = git(repo.dir, "status", "--porcelain");
  return {
    ...base,
    branch: git(repo.dir, "symbolic-ref", "--short", "--quiet", "HEAD"),
    commit,
    subject: git(repo.dir, "log", "-1", "--format=%s"),
    trunk,
    ahead: trunk ? ahead : null,
    behind: trunk ? behind : null,
    uncommitted:
      status === null ? null : status.split("\n").filter(Boolean).length,
    pushed: Boolean(git(repo.dir, "branch", "-r", "--contains", commit)),
  };
}

/** Whether a repository is part of the change: it holds a commit or an edit its trunk does not. */
export const inChange = (r) =>
  Boolean(r.commit) && (r.ahead === null || r.ahead > 0 || r.uncommitted !== 0);

/**
 * GitHub's word on a pushed commit: `{ pr, checks }`. `checks.state` is `passed`, `failed`, `running`, `none`
 * (the commit has no check) or `unknown` with why.
 */
export function onGithub(r, ask) {
  const pulls = ask(`repos/${r.slug}/commits/${r.commit}/pulls`);
  const open = (Array.isArray(pulls.value) ? pulls.value : []).filter(
    (p) => p.head?.ref === r.branch || p.head?.sha === r.commit,
  );
  const p = open.find((x) => x.state === "open") ?? open[0];
  const pr = p
    ? {
        number: p.number,
        url: p.html_url,
        state: p.merged_at ? "merged" : p.draft ? "draft" : p.state,
      }
    : null;
  const runs = ask(
    `repos/${r.slug}/commits/${r.commit}/check-runs?per_page=100`,
  );
  const statuses = ask(`repos/${r.slug}/commits/${r.commit}/status`);
  if (!Array.isArray(runs.value?.check_runs))
    return { pr, checks: { state: "unknown", why: runs.why ?? "no answer" } };
  const seen = [
    ...runs.value.check_runs.map((c) => ({
      name: c.name,
      state:
        c.status !== "completed"
          ? "running"
          : ["success", "neutral", "skipped"].includes(c.conclusion)
            ? "passed"
            : "failed",
    })),
    ...(statuses.value?.statuses ?? []).map((s) => ({
      name: s.context,
      state:
        s.state === "success"
          ? "passed"
          : s.state === "pending"
            ? "running"
            : "failed",
    })),
  ];
  const failed = seen.filter((c) => c.state === "failed").map((c) => c.name);
  const running = seen.filter((c) => c.state === "running").length;
  // A page of a hundred is not every check of a commit that has more.
  const all = runs.value.check_runs.length >= (runs.value.total_count ?? 0);
  return {
    pr,
    checks: {
      state: failed.length
        ? "failed"
        : running
          ? "running"
          : !all
            ? "unknown"
            : seen.length
              ? "passed"
              : "none",
      total: seen.length,
      ...(failed.length ? { failed } : {}),
      ...(!all && !failed.length && !running
        ? { why: "more than a hundred checks" }
        : {}),
    },
  };
}

/** Asks GitHub through `gh`: `{ value }`, or `{ why }`. */
export function askGh(env) {
  let absent = null;
  return (route) => {
    if (absent) return { why: absent };
    const r = spawnSync("gh", ["api", route], { encoding: "utf8", env });
    if (r.error) {
      absent = "gh is not installed";
      return { why: absent };
    }
    if (r.status !== 0)
      return {
        why: `gh: ${(r.stderr ?? "").trim().split("\n")[0] || `exit ${r.status}`}`,
      };
    try {
      return { value: JSON.parse(r.stdout) };
    } catch {
      return { why: "gh gave no JSON" };
    }
  };
}

export function readTests(root) {
  try {
    const j = JSON.parse(readFileSync(recordFile(root), "utf8"));
    return Array.isArray(j.runs) ? j.runs : [];
  } catch {
    return [];
  }
}

/**
 * Whether what is here now was tested together: the newest run whose commits are these. `state`: `passed`,
 * `failed`, `moved` (there is a run, and `moved` names what changed since the newest one) or `never`.
 */
export function testedTogether(repos, runs) {
  const now = repos.filter((r) => r.commit);
  const last = runs.at(-1);
  if (!last) return { state: "never" };
  const movedSince = (run) =>
    now
      .filter((r) => {
        const then = run.repos.find((x) => x.name === r.name);
        return !then || then.commit !== r.commit || r.uncommitted !== 0;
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

/** Runs the command once, here, and records every repository's commit with its exit code. */
export async function testChange(root, read, command, { env, now }) {
  const before = read();
  const exit = await new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), {
      stdio: "inherit",
      env,
    });
    child.on("error", (e) => {
      process.stderr.write(`error: ${command[0]}: ${e.message}\n`);
      resolve(127);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  const after = read();
  const moved = after
    .filter((r) => {
      const was = before.find((b) => b.name === r.name);
      return (
        was?.commit !== r.commit ||
        r.uncommitted !== 0 ||
        was?.uncommitted !== 0
      );
    })
    .map((r) => r.name);
  const run = {
    at: now().toISOString(),
    command: command.join(" "),
    exit,
    // Not these commits alone: an edit no commit holds, or a commit made while it ran.
    ...(moved.length ? { changedWhileRunning: moved } : {}),
    repos: before.map((r) => ({ name: r.name, commit: r.commit })),
  };
  const file = recordFile(root);
  writeFileSync(
    `${file}.next`,
    `${JSON.stringify({ version: 1, runs: [...readTests(root), run].slice(-KEEP) }, null, 2)}\n`,
  );
  renameSync(`${file}.next`, file);
  return { run, exit, moved };
}

const checksText = (c) =>
  !c
    ? "checks: not asked"
    : c.state === "failed"
      ? `checks: failed (${c.failed.join(", ")})`
      : c.state === "unknown"
        ? `checks: unknown (${c.why})`
        : c.state === "none"
          ? "checks: none on this commit"
          : `checks: ${c.state} (${c.total})`;

/** What keeps the change from being done, one line each: nothing it could not read is taken for good. */
export function openEnds(report) {
  const part = report.repos.filter((r) => r.inChange);
  const out = part.flatMap((r) => {
    if (r.uncommitted === null)
      return [`${r.name}: git could not say what is not committed`];
    if (r.uncommitted)
      return [
        `${r.name}: ${r.uncommitted} file${r.uncommitted === 1 ? "" : "s"} not committed`,
      ];
    if (!r.pushed) return [`${r.name}: ${r.commit.slice(0, 7)} is not pushed`];
    return ["passed", "none"].includes(r.checks?.state)
      ? []
      : [`${r.name}: ${checksText(r.checks)}`];
  });
  // One repository was tested by its own checks; several have to have been tested as they are now, at once.
  if (part.length > 1 && report.tested.state !== "passed")
    out.push(testedText(report.tested));
  return out;
}

const testedText = (t) =>
  t.state === "never"
    ? "tested together: never (hq change test -- <command>)"
    : t.state === "moved"
      ? `tested together: not as it is now; ${t.moved.join(", ")} changed since \`${t.command}\` ran at ${t.at}`
      : `tested together: ${t.state} at these commits (\`${t.command}\`, ${t.at})`;

export function changeLines(report) {
  const lines = [];
  const part = report.repos.filter((r) => r.inChange);
  const w = Math.max(0, ...part.map((r) => r.name.length));
  for (const r of part) {
    lines.push(
      `${r.name.padEnd(w)}  ${r.branch ?? "(no branch)"} ${r.commit.slice(0, 7)} ${r.subject ?? ""}`.trimEnd(),
    );
    const at = [
      r.trunk
        ? `${r.ahead} ahead, ${r.behind} behind ${r.trunk}`
        : "no trunk to compare with",
      ...(r.uncommitted
        ? [
            `${r.uncommitted} file${r.uncommitted === 1 ? "" : "s"} not committed`,
          ]
        : []),
      ...(r.ahead === 0
        ? []
        : r.pushed
          ? [
              r.pr
                ? `${r.pr.state} pull request ${r.pr.url}`
                : "no pull request",
              checksText(r.checks),
            ]
          : ["not pushed"]),
    ];
    lines.push(`${" ".repeat(w)}  ${at.join("; ")}`);
  }
  const still = report.repos.filter((r) => !r.inChange);
  if (still.length)
    lines.push(
      `not in the change: ${still.map((r) => (r.commit ? `${r.name}${r.behind ? ` (${r.behind} behind)` : ""}` : `${r.name} (not checked out)`)).join(", ")}`,
    );
  if (!part.length) lines.unshift("no change: every checkout is at its trunk");
  if (part.length) lines.push(testedText(report.tested));
  return lines;
}
