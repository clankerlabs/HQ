// The tables of a workspace, as numbered steps (src/shared/sql.ts). A step that was released is never changed.
import { addColumn, type Migration } from "../shared/sql.ts";

const TABLES = `
CREATE TABLE IF NOT EXISTS repos (
  name         TEXT PRIMARY KEY,
  url          TEXT NOT NULL,
  branch       TEXT NOT NULL DEFAULT 'main',
  head         TEXT,
  head_by      TEXT,
  head_at      INTEGER,
  provenance   TEXT,
  added_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id           TEXT PRIMARY KEY,
  info         TEXT NOT NULL DEFAULT '{}',
  joined_at    INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL
);
-- An agent's own log, for its owner only (GET /agents/:id/log), capped.
CREATE TABLE IF NOT EXISTS agent_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  agent        TEXT NOT NULL,
  at           INTEGER NOT NULL,
  line         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_logs_agent ON agent_logs (agent, id);
-- An agent's description (src/workspace/card.ts).
CREATE TABLE IF NOT EXISTS agent_cards (
  agent        TEXT PRIMARY KEY,
  card         TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_repos (
  agent        TEXT NOT NULL,
  repo         TEXT NOT NULL,
  head         TEXT,
  branch       TEXT,
  dirty        INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'unknown',
  detail       TEXT,
  ahead        INTEGER NOT NULL DEFAULT 0,
  behind       INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (agent, repo)
);
-- One row per finished run, for the overview's numbers (src/workspace/overview.ts). Derived from what the feed already
-- shows, so it is visible to the same people.
CREATE TABLE IF NOT EXISTS run_stats (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run          TEXT,
  agent        TEXT NOT NULL,
  at           INTEGER NOT NULL,
  state        TEXT NOT NULL,
  where_       TEXT,
  conversation TEXT,
  duration_ms  INTEGER NOT NULL DEFAULT 0,
  files        INTEGER NOT NULL DEFAULT 0,
  added        INTEGER NOT NULL DEFAULT 0,
  removed      INTEGER NOT NULL DEFAULT 0,
  tokens_in    INTEGER,
  tokens_out   INTEGER,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS run_stats_at ON run_stats (at);
-- A run reported twice counts once (NULL runs never collide).
CREATE UNIQUE INDEX IF NOT EXISTS run_stats_run ON run_stats (agent, run);
-- The log agents and the app follow. audience: set on an event of the chat this server once held, which only its members
-- could read. Nothing writes one any more, and an event that has one is shown to nobody.
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  type         TEXT NOT NULL,
  data         TEXT NOT NULL,
  audience     TEXT
);
-- The overview counts head moves over a window; without this it scans every event ever.
CREATE INDEX IF NOT EXISTS events_type_ts ON events (type, ts);
-- Incoming hooks (src/workspace/hooks.ts). conversation: the channel of the board; win_*: its rate limit's window.
CREATE TABLE IF NOT EXISTS hooks (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  conversation TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  win_start    INTEGER NOT NULL DEFAULT 0,
  win_count    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS hooks_conversation ON hooks (conversation);
-- The one address of the release checks (src/workspace/release-checks.ts).
CREATE TABLE IF NOT EXISTS release_checks (
  slot         INTEGER PRIMARY KEY CHECK (slot = 1),
  id           TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,
  integration  TEXT NOT NULL,
  app          TEXT NOT NULL,
  channel      TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  win_start    INTEGER NOT NULL DEFAULT 0,
  win_count    INTEGER NOT NULL DEFAULT 0
);
-- Reviews (src/workspace/reviews.ts).
CREATE TABLE IF NOT EXISTS reviews (
  id           TEXT PRIMARY KEY,
  repo         TEXT NOT NULL,
  title        TEXT NOT NULL,
  author       TEXT NOT NULL,
  author_agent TEXT,
  reviewers    TEXT NOT NULL DEFAULT '[]',
  pr_url       TEXT,
  state        TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'changes_requested', 'approved', 'closed')),
  channel      TEXT,
  thread       TEXT,
  asked_in     TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_updated ON reviews (updated_at);
CREATE TABLE IF NOT EXISTS review_revisions (
  review_id    TEXT NOT NULL,
  n            INTEGER NOT NULL,
  base         TEXT NOT NULL,
  head         TEXT NOT NULL,
  patch        TEXT NOT NULL,
  files        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (review_id, n)
);
CREATE TABLE IF NOT EXISTS review_comments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id    TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  path         TEXT NOT NULL,
  side         TEXT NOT NULL CHECK (side IN ('old', 'new')),
  line         INTEGER NOT NULL,
  body         TEXT NOT NULL,
  author       TEXT NOT NULL,
  resolved     INTEGER NOT NULL DEFAULT 0,
  sent_at      INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS review_comments_review ON review_comments (review_id, id);
`;

// What each person decided on a review's latest revision, and the files of a revision each has viewed.
const REVIEW_TOGETHER = `
CREATE TABLE review_decisions (
  review_id    TEXT NOT NULL,
  login        TEXT NOT NULL COLLATE NOCASE,
  decision     TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  decided_at   INTEGER NOT NULL,
  PRIMARY KEY (review_id, login)
);
CREATE TABLE review_views (
  review_id    TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  path         TEXT NOT NULL,
  login        TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (review_id, revision, path, login)
);
`;

export const WORKSPACE_MIGRATIONS: readonly Migration[] = [
  // Every table as it was when steps began to be numbered: a store written before then has some without their later columns.
  (sql) => {
    sql.exec(TABLES);
    addColumn(sql, "events", "audience", "TEXT");
    addColumn(sql, "agent_repos", "ahead", "INTEGER NOT NULL DEFAULT 0");
    addColumn(sql, "agent_repos", "behind", "INTEGER NOT NULL DEFAULT 0");
    addColumn(sql, "repos", "provenance", "TEXT");
    addColumn(sql, "reviews", "asked_in", "TEXT");
    // The working-tree diffs, removed: the table that held each agent's uncommitted changes and the feed lines they made.
    sql.exec("DROP TABLE IF EXISTS agent_changes");
    sql.exec("DELETE FROM events WHERE type = 'agent.changes'");
    // Whether an agent's going offline was told is a column, not a mark inside what the agent says of itself.
    addColumn(sql, "agents", "offline_announced", "INTEGER NOT NULL DEFAULT 0");
    sql.exec(
      "UPDATE agents SET offline_announced = 1, info = json_remove(info, '$._offline_announced') WHERE json_extract(info, '$._offline_announced')",
    );
  },
  (sql) => {
    sql.exec(REVIEW_TOGETHER);
  },
  // What a change does in plain words, and what a person said with their decision.
  (sql) => {
    addColumn(sql, "reviews", "summary", "TEXT");
    addColumn(sql, "review_decisions", "note", "TEXT");
  },
];
