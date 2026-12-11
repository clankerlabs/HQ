// src/overview.js -- the workspace's numbers, for people: what got done, what
// went wrong, what it cost, what changed. Pure: rows in, one answer out
// (src/index.js reads the rows, test/overview.test.mjs feeds it directly).
//
//   runs      one row per finished run (the run_stats table)
//   commits   the timestamps of the repositories' head moves
//   repos     what each agent reports per repository (the agent_repos table)
//   now/days  the window: the last `days` calendar days, today included
//   tz        minutes to ADD to UTC for the reader's calendar (Date#getTimezoneOffset negated)

export const DAY = 24 * 60 * 60 * 1000;
const OVERVIEW_DAYS = [1, 7, 30];
// A repository this many commits behind (or diverged) is worth a person's attention; one commit behind is just a push they have not fetched yet.
const BEHIND_ATTENTION = 3;
const RECENT = 8;
const ATTENTION = 8;

const sum = (rows, f) => rows.reduce((n, r) => n + (Number(f(r)) || 0), 0);

/** The start of the reader's calendar day containing `ms`, in UTC ms. */
export function dayStart(ms, tz = 0) {
  return Math.floor((ms + tz * 60_000) / DAY) * DAY - tz * 60_000;
}

export function overview({ runs = [], commits = [], repos = [], now, days = 7, tz = 0 }) {
  const n = OVERVIEW_DAYS.includes(days) ? days : 7;
  const today = dayStart(now, tz);
  const since = today - (n - 1) * DAY;
  const inWindow = runs.filter((r) => r.at >= since).sort((a, b) => b.at - a.at);
  const heads = commits.filter((t) => t >= since);

  const buckets = Array.from({ length: n }, (_, i) => ({
    day: since + i * DAY,
    runs: 0,
    failed: 0,
    commits: 0,
  }));
  const at = (t) => buckets[Math.min(n - 1, Math.max(0, Math.floor((dayStart(t, tz) - since) / DAY)))];
  for (const r of inWindow) {
    const b = at(r.at);
    b.runs++;
    if (r.state === "failed") b.failed++;
  }
  for (const t of heads) at(t).commits++;

  const reported = inWindow.filter((r) => r.tokens_in != null || r.tokens_out != null);
  const totals = {
    runs: inWindow.length,
    done: inWindow.filter((r) => r.state === "done").length,
    failed: inWindow.filter((r) => r.state === "failed").length,
    minutes: Math.round(sum(inWindow, (r) => r.duration_ms) / 60_000),
    added: sum(inWindow, (r) => r.added),
    removed: sum(inWindow, (r) => r.removed),
    commits: heads.length,
    // null, not 0, when no run in the window reported any: "unknown" is not "free".
    tokens: reported.length ? sum(reported, (r) => r.tokens_in) + sum(reported, (r) => r.tokens_out) : null,
    tokens_reported: reported.length,
  };

  const attention = [];
  for (const r of inWindow.filter((x) => x.state === "failed" && x.at >= now - DAY)) {
    attention.push({ kind: "failed", agent: r.agent, where: r.where_, error: r.error, at: r.at, conversation: r.conversation });
  }
  for (const r of repos) {
    if (r.status === "diverged" || (r.status === "behind" && r.behind >= BEHIND_ATTENTION)) {
      attention.push({ kind: r.status, agent: r.agent, repo: r.repo, behind: r.behind, ahead: r.ahead, at: r.updated_at });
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
    recent: inWindow.slice(0, RECENT).map((r) => ({
      run: r.run,
      agent: r.agent,
      at: r.at,
      state: r.state,
      where: r.where_,
      conversation: r.conversation,
      duration_ms: r.duration_ms,
      files: r.files,
      added: r.added,
      removed: r.removed,
    })),
  };
}
