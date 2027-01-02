// The Auth object's tables, as numbered steps (src/shared/sql.ts).
import { addColumn, type Migration } from "../shared/sql.ts";

/** What a row says of admission (src/auth/admission-lifecycle.ts), the same in every table that holds an answer. */
const ADMISSION_COLUMNS = `
  access_ok            INTEGER NOT NULL DEFAULT 1,
  access_detail        TEXT,
  access_checked_at    INTEGER,
  -- Since when the one asked could not answer (null while it does), when it may be asked again, and how many times in a
  -- row it did not.
  access_unknown_since INTEGER,
  access_retry_after   INTEGER,
  access_unknown_n     INTEGER NOT NULL DEFAULT 0`;

// Everything up to 4.2, whatever release wrote the store: the tables where they are missing, then the columns that later
// releases added to them.
const first: Migration = (sql) => {
  sql.exec(`
CREATE TABLE IF NOT EXISTS tokens (
  id           TEXT PRIMARY KEY,
  hash         TEXT NOT NULL UNIQUE,
  login        TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  agent        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER,
  -- 1 for a guest's token (GATEWAY_BOARD_GUESTS): it reaches the boards the person is a guest of, nothing else.
  guest        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tokens_login ON tokens (login);
CREATE TABLE IF NOT EXISTS people (
  github_id    INTEGER PRIMARY KEY,
  login        TEXT NOT NULL,
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  -- 1 when the person's last sign-in was as a guest: every gate had refused them (access_ok is 0 with it).
  guest        INTEGER NOT NULL DEFAULT 0,${ADMISSION_COLUMNS}
);
-- A board tied to a GitHub team: one row per person and team, written only from an answer.
CREATE TABLE IF NOT EXISTS team_access (
  login        TEXT NOT NULL,
  team         TEXT NOT NULL,${ADMISSION_COLUMNS},
  PRIMARY KEY (login, team)
);
-- The single-use tickets (hashed): a pod's, a socket's, the tools server's sign-in.
CREATE TABLE IF NOT EXISTS pod_tickets (
  hash         TEXT PRIMARY KEY,
  host         TEXT NOT NULL,
  login        TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
-- One row per counted action (key = "<action>:<login>"), until its window ends.
CREATE TABLE IF NOT EXISTS rate_hits (
  key          TEXT NOT NULL,
  at           INTEGER NOT NULL,
  until        INTEGER
);
CREATE INDEX IF NOT EXISTS rate_hits_key ON rate_hits (key, at);
-- When a person last wrote to one of their own agents on a board (GET /broker/asked wakes a sleeping pod by it).
CREATE TABLE IF NOT EXISTS asked (
  login        TEXT PRIMARY KEY,
  at           INTEGER NOT NULL
);
-- Connected services (src/connect/store.ts): one start in flight per state (hashed, single use), and one row per person
-- and server, whose value is AES-GCM ciphertext under the HKDF of GATEWAY_CONNECT_KEY beside a summary that is no secret
-- (JSON: the account, the workspaces the credential covers, where to manage them).
CREATE TABLE IF NOT EXISTS connect_states (
  hash         TEXT PRIMARY KEY,
  login        TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  name         TEXT NOT NULL,
  verifier     TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  login        TEXT NOT NULL,
  name         TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  blob         TEXT NOT NULL,
  expires_at   INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  summary      TEXT,
  -- The person's version at the write that made the row what it is (src/connect/connection-lifecycle.ts).
  generation   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (login, name)
);
-- A counter per person, moved by every change of their connections and of the addresses they allow: what the broker's long poll waits on.
CREATE TABLE IF NOT EXISTS connect_versions (
  login        TEXT PRIMARY KEY,
  version      INTEGER NOT NULL
);
-- The revoke outbox: a credential whose row is gone (disconnected, replaced, refused) but which its issuer may still
-- honour, tried until the issuer took it. \`next_at\` is when it is due (a claim moves it out by a lease).
CREATE TABLE IF NOT EXISTS revocations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  login        TEXT NOT NULL,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  blob         TEXT NOT NULL,
  tries        INTEGER NOT NULL DEFAULT 0,
  next_at      INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS revocations_due ON revocations (next_at);
CREATE INDEX IF NOT EXISTS revocations_login ON revocations (login, name);
-- When a service last said this person's team has no access to it. No secret: a login, a name and a time.
CREATE TABLE IF NOT EXISTS connect_refusals (
  login        TEXT NOT NULL,
  name         TEXT NOT NULL,
  at           INTEGER NOT NULL,
  PRIMARY KEY (login, name)
);
-- Frontends (src/board/frontend-store.ts): a board's own pages, and the sign-ins made through them.
CREATE TABLE IF NOT EXISTS board_frontends (
  id           TEXT PRIMARY KEY,
  board        TEXT NOT NULL,
  origin       TEXT NOT NULL,
  can          TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (board, origin)
);
CREATE TABLE IF NOT EXISTS frontend_tickets (
  hash         TEXT PRIMARY KEY,
  frontend     TEXT NOT NULL,
  login        TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS frontend_sessions (
  id           TEXT PRIMARY KEY,
  hash         TEXT NOT NULL UNIQUE,
  frontend     TEXT NOT NULL,
  login        TEXT NOT NULL,
  github_id    INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS frontend_sessions_frontend ON frontend_sessions (frontend);
-- Peers (src/peers/store.ts): the tokens that changed something (the replay window), the counters, and the peers'
-- answers about their teams.
CREATE TABLE IF NOT EXISTS peer_jti (
  peer         TEXT NOT NULL,
  jti          TEXT NOT NULL,
  exp          INTEGER NOT NULL,
  PRIMARY KEY (peer, jti)
);
CREATE INDEX IF NOT EXISTS peer_jti_exp ON peer_jti (exp);
CREATE TABLE IF NOT EXISTS peer_stats (
  peer         TEXT NOT NULL,
  what         TEXT NOT NULL,
  n            INTEGER NOT NULL DEFAULT 0,
  last_at      INTEGER NOT NULL,
  detail       TEXT,
  PRIMARY KEY (peer, what)
);
CREATE TABLE IF NOT EXISTS peer_access (
  peer         TEXT NOT NULL,
  team         TEXT NOT NULL,
  login        TEXT NOT NULL,${ADMISSION_COLUMNS},
  PRIMARY KEY (peer, team, login)
);
-- Alerts (src/push/store.ts): where a person's browsers hear from this gateway, and the one key pair it signs with. The
-- private key only signs notes to these devices, and is of no use without their addresses beside it.
CREATE TABLE IF NOT EXISTS push_devices (
  endpoint     TEXT PRIMARY KEY,
  login        TEXT NOT NULL,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  app          TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_devices_login ON push_devices (login);
CREATE TABLE IF NOT EXISTS push_keys (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  public_key   TEXT NOT NULL,
  jwk          TEXT NOT NULL
);
-- A person who wants no alert before \`until\`; \`held\` counts what was not sent meanwhile.
CREATE TABLE IF NOT EXISTS push_quiet (
  login        TEXT PRIMARY KEY,
  until        INTEGER NOT NULL,
  held         INTEGER NOT NULL DEFAULT 0
);
-- The tools server (src/tools/people.ts): one row per person who went in, their seat there, whether they are in now, and
-- when to ask about them again.
CREATE TABLE IF NOT EXISTS tools_people (
  github_id    INTEGER PRIMARY KEY,
  login        TEXT NOT NULL,
  seat         INTEGER NOT NULL,
  -- 1 from the sign-in there until the removal there was confirmed.
  inside       INTEGER NOT NULL,
  check_at     INTEGER NOT NULL
);
-- The connectors' schedules that may ask their person first (src/tools/asks.ts).
CREATE TABLE IF NOT EXISTS tools_asks (
  login        TEXT NOT NULL,
  integration  TEXT NOT NULL,
  app          TEXT NOT NULL,
  name         TEXT NOT NULL,
  schedule     TEXT NOT NULL,
  check_at     INTEGER NOT NULL,
  told         TEXT,
  PRIMARY KEY (login, integration, app, schedule)
);
CREATE INDEX IF NOT EXISTS tools_asks_check ON tools_asks (check_at);
DROP TABLE IF EXISTS idempotency;
`);
  // A workspace an early release kept in a column of its own is the one workspace the connection covers.
  if (addColumn(sql, "connections", "summary", "TEXT")) {
    sql.exec(
      "UPDATE connections SET summary = json_object('workspaces', json_array(json_object('id', workspace, 'label', workspace))) WHERE workspace IS NOT NULL AND workspace != ''",
    );
  }
  addColumn(sql, "connections", "generation", "INTEGER NOT NULL DEFAULT 0");
  addColumn(sql, "people", "access_unknown_since", "INTEGER");
  addColumn(sql, "people", "access_retry_after", "INTEGER");
  addColumn(sql, "people", "access_unknown_n", "INTEGER NOT NULL DEFAULT 0");
  addColumn(sql, "people", "guest", "INTEGER NOT NULL DEFAULT 0");
  addColumn(sql, "tokens", "guest", "INTEGER NOT NULL DEFAULT 0");
  // Longer than any window a caller asks for, then swept like the rest.
  if (addColumn(sql, "rate_hits", "until", "INTEGER"))
    sql.exec("UPDATE rate_hits SET until = at + 3600000");
};

/** Channels shared with another HQ (src/shares/store.ts), in place of the gateways an operator declared. */
const shares: Migration = (sql) => {
  sql.exec(`
DROP TABLE IF EXISTS peer_jti;
DROP TABLE IF EXISTS peer_stats;
DROP TABLE IF EXISTS peer_access;
CREATE TABLE shares (
  id           TEXT PRIMARY KEY,
  board        TEXT NOT NULL,
  channel      TEXT NOT NULL,
  partner      TEXT NOT NULL,
  peer         TEXT NOT NULL,
  can_write    INTEGER NOT NULL,
  state        TEXT NOT NULL,
  -- Of the link while it is invited, of the other HQ's key once it is accepted.
  secret_hash  TEXT NOT NULL UNIQUE,
  created_by   TEXT NOT NULL,
  expires_at   INTEGER NOT NULL,
  UNIQUE (board, channel)
);
`);
};

/** The addresses a person lets their agents reach for a while, past the list their team keeps (src/connect/addresses.ts). */
const allowedAddresses: Migration = (sql) => {
  sql.exec(`
CREATE TABLE allowed_addresses (
  login        TEXT NOT NULL,
  host         TEXT NOT NULL,
  until        INTEGER NOT NULL,
  PRIMARY KEY (login, host)
);
`);
};

export const AUTH_MIGRATIONS: readonly Migration[] = [
  first,
  shares,
  allowedAddresses,
];
