// The workspace's numbers, for people: what got done, what went wrong, what it cost, what changed. Pure: rows in, one
// answer out (src/workspace/agents.ts reads the rows).
import type { Row } from "../shared/sql.ts";

/** A finished run (the `run_stats` table). */
export type RunRow = Row & {
  run: string | null;
  agent: string;
  at: number;
  state: string;
  where_: string | null;
  conversation: string | null;
  duration_ms: number;
  files: number;
  added: number;
  removed: number;
  tokens_in: number | null;
  tokens_out: number | null;
  error: string | null;
};
/** What an agent reports of one repository (the `agent_repos` table). */
export type AgentRepoRow = Row & {
  agent: string;
  repo: string;
  head: string | null;
  branch: string | null;
  dirty: number;
  status: string;
  detail: string | null;
  ahead: number;
  behind: number;
  updated_at: number;
};

export interface OverviewInput {
  readonly runs?: readonly RunRow[];
  /** When the repositories' heads moved (ms). */
  readonly commits?: readonly number[];
  readonly repos?: readonly AgentRepoRow[];
  readonly now: number;
  /** The window: the last `days` calendar days, today included. */
  readonly days?: number;
  /** Minutes to ADD to UTC for the reader's calendar (`Date#getTimezoneOffset` negated). */
  readonly tz?: number;
}

type Attention =
  | {
      kind: "failed";
      agent: string;
      where: string | null;
      error: string | null;
      at: number;
      conversation: string | null;
    }
  | {
      kind: string;
      agent: string;
      repo: string;
      behind: number;
      ahead: number;
      at: number;
    };

export const DAY = 24 * 60 * 60 * 1000;
const OVERVIEW_DAYS = [1, 7, 30];
// A repository this many commits behind (or diverged) is worth a person's attention; one commit behind is just a push they have not fetched yet.
const BEHIND_ATTENTION = 3;
const RECENT = 8;
const ATTENTION = 8;

const sum = (
  runs: readonly RunRow[],
  f: (run: RunRow) => number | null,
): number => runs.reduce((n, run) => n + (f(run) ?? 0), 0);

/** The start of the reader's calendar day containing `ms`, in UTC ms. */
export function dayStart(ms: number, tz = 0): number {
  return Math.floor((ms + tz * 60_000) / DAY) * DAY - tz * 60_000;
}

export function overview({
  runs = [],
  commits = [],
  repos = [],
  now,
  days = 7,
  tz = 0,
}: OverviewInput) {
  const n = OVERVIEW_DAYS.includes(days) ? days : 7;
  const today = dayStart(now, tz);
  const since = today - (n - 1) * DAY;
  const inWindow = runs
    .filter((run) => run.at >= since)
    .sort((a, b) => b.at - a.at);
  const heads = commits.filter((t) => t >= since);

  const buckets = Array.from({ length: n }, (_, i) => ({
    day: since + i * DAY,
    runs: 0,
    failed: 0,
    commits: 0,
  }));
  const add = (at: number, what: "runs" | "failed" | "commits"): void => {
    const bucket =
      buckets[
        Math.min(
          n - 1,
          Math.max(0, Math.floor((dayStart(at, tz) - since) / DAY)),
        )
      ];
    if (bucket) bucket[what] += 1;
  };
  for (const run of inWindow) {
    add(run.at, "runs");
    if (run.state === "failed") add(run.at, "failed");
  }
  for (const at of heads) add(at, "commits");

  const reported = inWindow.filter(
    (run) => run.tokens_in !== null || run.tokens_out !== null,
  );
  const totals = {
    runs: inWindow.length,
    done: inWindow.filter((run) => run.state === "done").length,
    failed: inWindow.filter((run) => run.state === "failed").length,
    minutes: Math.round(sum(inWindow, (run) => run.duration_ms) / 60_000),
    added: sum(inWindow, (run) => run.added),
    removed: sum(inWindow, (run) => run.removed),
    commits: heads.length,
    // null, not 0, when no run in the window reported any: "unknown" is not "free".
    tokens: reported.length
      ? sum(reported, (run) => run.tokens_in) +
        sum(reported, (run) => run.tokens_out)
      : null,
    tokens_reported: reported.length,
  };

  const attention: Attention[] = [];
  for (const run of inWindow.filter(
    (x) => x.state === "failed" && x.at >= now - DAY,
  )) {
    attention.push({
      kind: "failed",
      agent: run.agent,
      where: run.where_,
      error: run.error,
      at: run.at,
      conversation: run.conversation,
    });
  }
  for (const repo of repos) {
    if (
      repo.status === "diverged" ||
      (repo.status === "behind" && repo.behind >= BEHIND_ATTENTION)
    ) {
      attention.push({
        kind: repo.status,
        agent: repo.agent,
        repo: repo.repo,
        behind: repo.behind,
        ahead: repo.ahead,
        at: repo.updated_at,
      });
    }
  }
  attention.sort((a, b) => b.at - a.at);

  return {
    days: n,
    totals,
    byDay: buckets,
    // The list is bounded; the count is not, so "8 need a look" never understates 30.
    attention_total: attention.length,
    attention: attention.slice(0, ATTENTION),
    recent: inWindow.slice(0, RECENT).map((run) => ({
      run: run.run,
      agent: run.agent,
      at: run.at,
      state: run.state,
      where: run.where_,
      conversation: run.conversation,
      duration_ms: run.duration_ms,
      files: run.files,
      added: run.added,
      removed: run.removed,
    })),
  };
}
