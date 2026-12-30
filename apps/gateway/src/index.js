// gateway server: keeps the git repos of a workspace in sync across many
// agents, and serves the boards those agents and their people talk on. Runs on
// workerd (https://github.com/cloudflare/workerd), Cloudflare's open-source
// Workers runtime; `gateway-server serve` starts it.
//
// Identity is the GitHub login (src/auth.js). The Worker verifies the token on
// every request and hands the Workspace object the principal it resolved; the
// object then refuses any request that names a different agent.
//
// One Durable Object per workspace, backed by its own SQLite database. It stores
// STATE about repositories and agents:
//   repos       the manifest: name, url, branch, and the current head
//   agents      every agent that heartbeats, with its local state per repo,
//               its card, its log and what it ran
//   events      an append-only log of that state, which agents and the app
//               follow (long-poll or WebSocket)
//   hooks       the incoming hooks of the workspace's board (src/hooks.js)
//   reviews     pushed ranges the workspace reviews: revisions, comments, a state (src/reviews.js)
//
// Talking, asking and handing out work are NOT here: they are the boards'
// (src/boards.js, the open board protocol at /b). A workspace may still
// hold tables of the chat, the messages and the claims from an earlier version;
// nothing reads or writes them.
//
// The server never runs git. Agents run the CLI (bin/coordinator.mjs), which
// clones/fetches/fast-forwards the local checkouts to the heads the server
// knows about and publishes new heads after a push.

import { Auth, AuthError, authCall, authRoutes, authenticate, githubSettings, podSettings, sha256 } from "./auth.js";
import { logAccessRecheckPolicy } from "./access-policy.js";
import { boardCall, boardOfWorkspace, boardRoutes, boardsAvailable, boardsHealth, frontendSessionRoutes, profileOf, workspaceAccess } from "./boards.js";
import { brokerRoutes } from "./broker.js";
import { guestFrontGate } from "./guest-gate.js";
import { peerRoutes } from "./peers.js";
import { directoryRoutes } from "./directory.js";
import { connectRoutes } from "./connect.js";
import { toolsRoutes } from "./tools.js";
import { toolsPersonRoutes } from "./tools-person.js";
import { integrationRoutes, startRun } from "./integrations.js";
import { CardError, cardSummary, normalizeCard, servedCard } from "./card.js";
import { QUIET_MAX_MS, parseDevice } from "./push.js";
import { ReleaseChecks } from "./release-checks.js";
import RELEASE_CHECK_MANIFEST from "../lib/release-check/package.json?text";
import RELEASE_CHECK_INDEX from "../lib/release-check/index.ts?text";
import RELEASE_CHECK_CHECK from "../lib/release-check/check.ts?text";
import RELEASE_CHECK_RULES from "../lib/release-check/rules.ts?text";
import RELEASE_CHECK_SETTINGS from "../lib/release-check/settings.ts?text";
import { HOOK_BODY_MAX_BYTES, HOOK_ID_RE, HOOK_SECRET_RE, Hooks, hookError, hookMacOk, hookNotFound } from "./hooks.js";
import { WorkError, int, normalizeActivity } from "./work.js";
import { DAY, overview as rollup } from "./overview.js";
import { LoginSecrets } from "./login-secrets.js";
import { Reviews } from "./reviews.js";
import { branchProblem, repoUrlProblem } from "@clankerlabs/coordinator/repo-spec";
import { BODY_MAX_BYTES, boundedBody } from "./util.js";

/** The app that looks for releases, as its files: handed to the tools server as they are. */
const RELEASE_CHECK_FILES = { "package.json": RELEASE_CHECK_MANIFEST, "index.ts": RELEASE_CHECK_INDEX, "check.ts": RELEASE_CHECK_CHECK, "rules.ts": RELEASE_CHECK_RULES, "settings.ts": RELEASE_CHECK_SETTINGS };

export { Auth };
export { BoardObject, BoardRegistry } from "./board/object.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repos (
  name       TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  branch     TEXT NOT NULL DEFAULT 'main',
  head       TEXT,
  head_by    TEXT,
  head_at    INTEGER,
  provenance TEXT,
  added_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id        TEXT PRIMARY KEY,
  info      TEXT NOT NULL DEFAULT '{}',
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
-- An agent's own log, for its owner only (GET /agents/:id/log), capped.
CREATE TABLE IF NOT EXISTS agent_logs (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  at    INTEGER NOT NULL,
  line  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_logs_agent ON agent_logs (agent, id);
-- An agent's description (src/card.js), served by gateway.
CREATE TABLE IF NOT EXISTS agent_cards (
  agent      TEXT PRIMARY KEY,
  card       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_repos (
  agent      TEXT NOT NULL,
  repo       TEXT NOT NULL,
  head       TEXT,
  branch     TEXT,
  dirty      INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'unknown',
  detail     TEXT,
  ahead      INTEGER NOT NULL DEFAULT 0,
  behind     INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent, repo)
);
-- One row per finished run, for the overview's numbers (src/overview.js).
-- Derived from what the feed already shows, so it is visible to the same people.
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
CREATE TABLE IF NOT EXISTS events (
  seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  ts   INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
-- The overview counts head moves over a window; without this it scans every event ever.
CREATE INDEX IF NOT EXISTS events_type_ts ON events (type, ts);
`;

// Defaults; `gateway-server serve` can override the *_MS ones through bindings
// (GATEWAY_AGENT_OFFLINE_MS, GATEWAY_AGENT_FORGET_MS, GATEWAY_ALARM_MS).
const DEFAULTS = {
  AGENT_OFFLINE_MS: 5 * 60 * 1000, // no heartbeat for 5 min => offline
  AGENT_FORGET_MS: 24 * 60 * 60 * 1000, // forget an agent after a day
  ALARM_MS: 60_000, // sweep period for expiries
};
const RUN_STATS_KEEP_MS = 35 * DAY; // the overview reaches back 30 days, plus a day's margin for the reader's time zone
const LONG_POLL_MAX_MS = 25_000;
const EVENT_PAGE = 200;
// What the workspace's activity feed is made of (GET /activity): public
// events only -- an event with an audience never appears there.
const ACTIVITY_TYPES = [
  "agent.activity",
  "agent.state",
  "agent.joined",
  "agent.left",
  "head",
  "repo.added",
  "repo.removed",
  "review.opened",
  "review.revised",
  "review.commented",
  "review.state",
];

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
const text = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
// Failures carry a stable `code`, a `detail` and, where useful, a `fix`.
const error = (status, code, detail, extra = {}) =>
  json({ error: detail, code, detail, ...extra }, status);

// The agent a request acts as. With GitHub sign-in the token decides, and a
// request that names a different agent is refused rather than quietly rewritten.
// Open mode (no principal) takes the agent the request names.
function actingAs(p, claimed) {
  if (!p) return { agent: claimed };
  if (claimed !== undefined && claimed !== null && claimed !== "" && claimed !== p.agent) {
    return { error: error(403, "not_you", `this token acts as ${p.agent}, not ${claimed}`) };
  }
  return { agent: p.agent };
}
// The principal the Worker attached. The Worker strips this header from every
// incoming request, so a client cannot set it.
function principalOf(request) {
  const h = request.headers.get("x-gateway-principal");
  if (!h) return null;
  try {
    return JSON.parse(h);
  } catch {
    return null;
  }
}
function attachmentOf(ws) {
  try {
    return ws.deserializeAttachment();
  } catch {
    return null;
  }
}

/** Whose browser may ask for alerts: a person's login, never an agent's name (`ada.pod`). */
const DEVICE_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The most an agent's `info` may be (JSON characters), in one heartbeat and after it is merged into what is kept. */
const HEARTBEAT_INFO_MAX_BYTES = 16 * 1024;
// What an agent in a pod reports of it (packages/coordinator/src/agent.mjs readPod): the
// public name, the dev container it shows and the ones it can show. Bounded
// and reshaped here; anything else in it is dropped.
const POD_TEXT = /^[A-Za-z0-9._/-]{1,200}$/;
function podInfo(v) {
  if (!v || typeof v !== "object") return null;
  const text = (x) => (typeof x === "string" && POD_TEXT.test(x) ? x : "");
  const members = (Array.isArray(v.members) ? v.members : [])
    .slice(0, 16)
    .map((m) => ({ slug: text(m?.slug), name: text(m?.name) }))
    .filter((m) => m.slug && m.name);
  return { project: text(v.project), hostname: text(v.hostname), selected: text(v.selected), members };
}

// An agent's sign-in secret (submitAgentLogin, src/login-secrets.js): its size, and what an ask's id looks like.
const LOGIN_SECRET_MAX = 8192;
const LOGIN_ASK_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

// An agent's log: rows kept per agent, lines taken per heartbeat.
const LOG_KEEP = 500;
const LOG_PER_BEAT = 50;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Workspace {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.waiters = []; // long-poll resolvers, in-memory only
    // What a person typed to finish their agent's own sign-in, kept for that agent (src/login-secrets.js).
    // In memory only, never stored and never in the log.
    this.loginSecrets = new LoginSecrets(() => this.now());
    this.cfg = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      const v = Number(env?.["GATEWAY_" + k]);
      if (Number.isFinite(v) && v > 0) this.cfg[k] = v;
    }
    this.hooks = new Hooks(this);
    this.reviews = new Reviews(this);
    this.releaseChecks = new ReleaseChecks(this);
    this.state.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA);
      // Older cells have no audience column: an event without one is everyone's.
      try {
        this.sql.exec("ALTER TABLE events ADD COLUMN audience TEXT");
      } catch {
        /* already there */
      }
      this.hooks.init();
      this.releaseChecks.init();
      this.reviews.init();
      // Cells created before ahead/behind were counted get the columns added.
      for (const col of ["ahead", "behind"]) {
        try {
          this.sql.exec(`ALTER TABLE agent_repos ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
        } catch {
          /* already there */
        }
      }
      // Cells created before `provenance` existed get the column added.
      try {
        this.sql.exec("ALTER TABLE repos ADD COLUMN provenance TEXT");
      } catch {
        /* already there */
      }
      // Cells from before the working-tree diffs were removed: the table that held each agent's
      // uncommitted changes, and the feed lines they made, are dropped.
      this.sql.exec("DROP TABLE IF EXISTS agent_changes");
      this.sql.exec("DELETE FROM events WHERE type = 'agent.changes'");
    });
  }

  // ---- storage helpers --------------------------------------------------

  q(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }
  one(query, ...params) {
    return this.q(query, ...params)[0] ?? null;
  }
  now() {
    return Date.now();
  }

  // Append an event, wake long-pollers, push to WebSockets. `only` limits the
  // WebSocket push to sockets attached to those agent ids. `audience` (member
  // ids) is stored with the event: the log and the push then reach only them.
  emit(type, data, only = null, audience = null) {
    const ts = this.now();
    const row = this.one(
      "INSERT INTO events (ts, type, data, audience) VALUES (?, ?, ?, ?) RETURNING seq",
      ts,
      type,
      JSON.stringify(data),
      audience ? JSON.stringify(audience) : null,
    );
    const ev = { seq: row.seq, ts, type, data };
    const msg = JSON.stringify({ kind: "event", event: ev });
    for (const ws of this.state.getWebSockets()) {
      if (audience && !audience.includes(attachmentOf(ws)?.agent)) continue;
      if (only) {
        let att = null;
        try {
          att = ws.deserializeAttachment();
        } catch {
          /* none */
        }
        if (!att?.agent || !only.includes(att.agent)) continue;
      }
      try {
        ws.send(msg);
      } catch {
        /* closed socket: ignore */
      }
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
    return ev;
  }

  // An EPHEMERAL event (typing, streamed text): pushed to the sockets of
  // `audience` (every socket when null), never stored, no seq.
  push(event, audience = null) {
    const msg = JSON.stringify({ kind: "event", event: { seq: null, ts: this.now(), ephemeral: true, ...event } });
    for (const ws of this.state.getWebSockets()) {
      if (audience && !audience.includes(attachmentOf(ws)?.agent)) continue;
      try {
        ws.send(msg);
      } catch {
        /* closed socket: ignore */
      }
    }
  }

  async ensureAlarm() {
    if ((await this.state.storage.getAlarm()) == null) {
      await this.state.storage.setAlarm(this.now() + this.cfg.ALARM_MS);
    }
  }

  // ---- views --------------------------------------------------------------

  repoRows() {
    return this.q("SELECT * FROM repos ORDER BY name").map((r) => ({
      ...r,
      provenance: r.provenance ? safeJson(r.provenance) : null,
    }));
  }

  agentRows() {
    const now = this.now();
    const agents = this.q("SELECT * FROM agents ORDER BY id").map((a) => ({
      id: a.id,
      info: safeJson(a.info),
      joined_at: a.joined_at,
      last_seen: a.last_seen,
      online: now - a.last_seen < this.cfg.AGENT_OFFLINE_MS,
      card: null,
      repos: {},
    }));
    const byId = new Map(agents.map((a) => [a.id, a]));
    for (const c of this.q("SELECT agent, card FROM agent_cards")) {
      const a = byId.get(c.agent);
      if (a) a.card = cardSummary(safeJson(c.card, null));
    }
    for (const r of this.q("SELECT * FROM agent_repos ORDER BY repo")) {
      const a = byId.get(r.agent);
      if (!a) continue;
      a.repos[r.repo] = {
        head: r.head,
        branch: r.branch,
        dirty: !!r.dirty,
        status: r.status,
        detail: r.detail,
        ahead: r.ahead,
        behind: r.behind,
        updated_at: r.updated_at,
      };
    }
    return agents;
  }

  lastSeq() {
    return this.one("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").seq;
  }

  snapshot() {
    return {
      workspace: this.state.id.name ?? null,
      now: this.now(),
      seq: this.lastSeq(),
      repos: this.repoRows(),
      agents: this.agentRows(),
    };
  }

  summary() {
    const s = this.snapshot();
    const lines = [`# workspace ${s.workspace ?? ""} (seq ${s.seq})`, ""];
    lines.push("## repos");
    if (!s.repos.length) lines.push("(none; add one with PUT /repos/<name>)");
    for (const r of s.repos) {
      lines.push(
        `- ${r.name}  ${r.url}  branch=${r.branch}  head=${short(r.head)}` +
          (r.head_by ? `  (by ${r.head_by}, ${ago(s.now, r.head_at)})` : "") +
          (r.provenance?.session ? `  session=${r.provenance.session}` : ""),
      );
    }
    lines.push("", "## agents");
    if (!s.agents.length) lines.push("(none)");
    for (const a of s.agents) {
      lines.push(
        `- ${a.id}  ${a.online ? "online" : "offline"}  seen ${ago(s.now, a.last_seen)}` +
          (a.info?.task ? `  task: ${a.info.task}` : ""),
      );
      for (const [repo, st] of Object.entries(a.repos)) {
        const srv = s.repos.find((r) => r.name === repo);
        const rel =
          srv && srv.head && st.head
            ? st.head === srv.head
              ? "at head"
              : st.status
            : st.status;
        lines.push(
          `    ${repo}: ${rel}  head=${short(st.head)}${st.dirty ? "  DIRTY" : ""}` +
            (st.detail ? `  ${st.detail}` : ""),
        );
      }
    }
    return lines.join("\n") + "\n";
  }

  // ---- repos ---------------------------------------------------------------

  // The list is what every syncing agent clones and fetches: a person writes it (an agent token
  // never does), and what git is handed is checked here (lib/repo-spec.mjs) and again by the client.
  // `p` is null in open mode, a server on this machine with no sign-in: a folder is an address there.
  upsertRepo(name, body, p = null) {
    if (p && p.agent !== p.login) return error(403, "person_only", "the repository list is changed by a person, not by an agent's token");
    if (!NAME_RE.test(name)) return error(400, "bad_name", "invalid repo name");
    if (!body || typeof body.url !== "string" || !body.url) {
      return error(400, "bad_request", "body.url is required");
    }
    const branch = typeof body.branch === "string" && body.branch ? body.branch : "main";
    const bad = repoUrlProblem(body.url, { local: !p }) || branchProblem(branch);
    if (bad) return error(400, "bad_request", bad);
    const existing = this.one("SELECT * FROM repos WHERE name = ?", name);
    const now = this.now();
    if (existing) {
      this.q("UPDATE repos SET url = ?, branch = ? WHERE name = ?", body.url, branch, name);
      if (existing.branch !== branch) {
        // A head and every agent's status were about the old branch: none of it says where the new one is.
        this.q("UPDATE repos SET head = NULL, head_by = NULL, head_at = NULL, provenance = NULL WHERE name = ?", name);
        this.q("DELETE FROM agent_repos WHERE repo = ?", name);
      }
      this.emit("repo.updated", { name, url: body.url, branch });
    } else {
      this.q(
        "INSERT INTO repos (name, url, branch, head, head_by, head_at, provenance, added_at) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?)",
        name,
        body.url,
        branch,
        now,
      );
      this.emit("repo.added", { name, url: body.url, branch });
    }
    return json(this.repoRows().find((r) => r.name === name), existing ? 200 : 201);
  }

  removeRepo(name, p = null) {
    if (p && p.agent !== p.login) return error(403, "person_only", "the repository list is changed by a person, not by an agent's token");
    const existing = this.one("SELECT * FROM repos WHERE name = ?", name);
    if (!existing) return error(404, "not_found", "no such repo");
    this.q("DELETE FROM repos WHERE name = ?", name);
    this.q("DELETE FROM agent_repos WHERE repo = ?", name);
    this.emit("repo.removed", { name });
    return json({ ok: true });
  }

  setHead(name, body, p = null) {
    const repo = this.one("SELECT * FROM repos WHERE name = ?", name);
    if (!repo) return error(404, "not_found", "no such repo");
    const sha = String(body?.sha ?? "").toLowerCase();
    if (!SHA_RE.test(sha)) return error(400, "bad_request", "body.sha must be a commit sha");
    const who = actingAs(p, typeof body?.agent === "string" ? body.agent : undefined);
    if (who.error) return who.error;
    const agent = who.agent ?? null;
    if (body?.expect !== undefined && body.expect !== repo.head) {
      return error(409, "head_moved", "head moved since you read it", { head: repo.head });
    }
    // Optional provenance: anything the publisher knows about where the commit
    // came from (the CLI sends {session} when GATEWAY_SESSION or --session is set).
    let provenance = null;
    if (body?.provenance && typeof body.provenance === "object") {
      provenance = JSON.stringify(body.provenance).slice(0, 4096);
    }
    if (repo.head === sha) {
      if (provenance && !repo.provenance) {
        this.q("UPDATE repos SET provenance = ? WHERE name = ?", provenance, name);
      }
      const kept = provenance ?? repo.provenance;
      return json({ ...repo, provenance: kept ? safeJson(kept) : null, changed: false });
    }
    // The workspace's head only moves forward. This server holds no commits, so it cannot tell a
    // descendant from an ancestor; what it can tell is that the repository was ALREADY at that commit
    // since it was last (re)configured, which is a move back. `force` says it is on purpose.
    if (body?.force !== true && this.wasHead(name, sha)) {
      return error(409, "head_regressed", "that commit was this repository's head before: the head does not move back (force: true says it is meant)", { head: repo.head });
    }
    const now = this.now();
    this.q(
      "UPDATE repos SET head = ?, head_by = ?, head_at = ?, provenance = ? WHERE name = ?",
      sha,
      agent,
      now,
      provenance,
      name,
    );
    this.emit("head", {
      repo: name,
      branch: repo.branch,
      sha,
      previous: repo.head,
      agent,
      message: typeof body?.message === "string" ? body.message.slice(0, 500) : null,
      provenance: provenance ? safeJson(provenance) : null,
    });
    return json({ ...repo, head: sha, head_by: agent, head_at: now, provenance: provenance ? safeJson(provenance) : null, changed: true });
  }

  // Was `sha` this repository's head since it was last added or reconfigured? (`sha` is hex, `name` a repo name.)
  wasHead(name, sha) {
    // `_` and `%` are legal in a repository name and are wildcards in LIKE: both are matched as themselves.
    const like = (text) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
    const since = this.one("SELECT MAX(seq) AS seq FROM events WHERE type IN ('repo.added', 'repo.updated') AND data LIKE ? ESCAPE '\\'", like(`"name":"${name}"`))?.seq ?? 0;
    return !!this.one("SELECT 1 AS n FROM events WHERE type = 'head' AND seq > ? AND data LIKE ? ESCAPE '\\' AND data LIKE ? ESCAPE '\\' LIMIT 1", since, like(`"repo":"${name}"`), like(`"sha":"${sha}"`));
  }

  // ---- agents ----------------------------------------------------------------

  async heartbeat(id, body, p = null) {
    const who = actingAs(p, id);
    if (who.error) return who.error;
    id = who.agent;
    if (!NAME_RE.test(id)) return error(400, "bad_name", "invalid agent id");
    const now = this.now();
    const existing = this.one("SELECT * FROM agents WHERE id = ?", id);
    const info = body && typeof body.info === "object" && body.info ? { ...body.info } : {};
    // What an agent says of itself is kept and sent to every sidebar: a few kilobytes, never more (a pod's own is under 8).
    if (JSON.stringify(info).length > HEARTBEAT_INFO_MAX_BYTES) return error(413, "too_large", `a heartbeat's info is at most ${HEARTBEAT_INFO_MAX_BYTES} bytes`);
    if ("pod" in info) info.pod = podInfo(info.pod);
    if (existing) {
      const merged = { ...safeJson(existing.info), ...info };
      if (JSON.stringify(merged).length > HEARTBEAT_INFO_MAX_BYTES) return error(413, "too_large", `an agent's info is at most ${HEARTBEAT_INFO_MAX_BYTES} bytes`);
      delete merged._offline_announced; // it is back; announce the next outage again
      this.q("UPDATE agents SET last_seen = ?, info = ? WHERE id = ?", now, JSON.stringify(merged), id);
      if (now - existing.last_seen >= this.cfg.AGENT_OFFLINE_MS) this.emit("agent.online", { agent: id });
      // Whether its coding agent is signed in shows in every sidebar: say so when it changes.
      const before = safeJson(existing.info)?.auth;
      if (info.auth !== undefined && info.auth !== before) this.emit("agent.updated", { agent: id, auth: info.auth });
      // Which dev container its pod's public name shows, likewise.
      const shownBefore = safeJson(existing.info)?.pod?.selected ?? null;
      if (info.pod !== undefined && (info.pod?.selected ?? null) !== shownBefore) this.emit("agent.updated", { agent: id, pod: info.pod });
    } else {
      this.q(
        "INSERT INTO agents (id, info, joined_at, last_seen) VALUES (?, ?, ?, ?)",
        id,
        JSON.stringify(info),
        now,
        now,
      );
      this.emit("agent.joined", { agent: id, info });
    }
    this.appendLog(id, body?.log);
    const repos = body && typeof body.repos === "object" && body.repos ? body.repos : {};
    const changes = [];
    for (const [repo, st] of Object.entries(repos)) {
      if (!NAME_RE.test(repo) || !st || typeof st !== "object") continue;
      const prev = this.one(
        "SELECT * FROM agent_repos WHERE agent = ? AND repo = ?",
        id,
        repo,
      );
      const row = {
        head: typeof st.head === "string" ? st.head : null,
        branch: typeof st.branch === "string" ? st.branch : null,
        dirty: st.dirty ? 1 : 0,
        status: typeof st.status === "string" ? st.status : "unknown",
        detail: typeof st.detail === "string" ? st.detail.slice(0, 500) : null,
        ahead: int(st.ahead),
        behind: int(st.behind),
      };
      this.q(
        `INSERT INTO agent_repos (agent, repo, head, branch, dirty, status, detail, ahead, behind, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent, repo) DO UPDATE SET head = excluded.head, branch = excluded.branch,
           dirty = excluded.dirty, status = excluded.status, detail = excluded.detail,
           ahead = excluded.ahead, behind = excluded.behind, updated_at = excluded.updated_at`,
        id,
        repo,
        row.head,
        row.branch,
        row.dirty,
        row.status,
        row.detail,
        row.ahead,
        row.behind,
        now,
      );
      if (
        !prev ||
        prev.head !== row.head ||
        prev.dirty !== row.dirty ||
        prev.status !== row.status
      ) {
        changes.push({ repo, ...row, dirty: !!row.dirty });
      }
    }
    if (changes.length) this.emit("agent.state", { agent: id, repos: changes });
    await this.ensureAlarm();
    return json({ ok: true, seq: this.lastSeq(), now });
  }

  removeAgent(id, p = null) {
    // A person may remove themselves and their own agents (login.label).
    if (p && id !== p.login && !id.startsWith(p.login + ".")) {
      return error(403, "not_you", `${p.agent} cannot remove ${id}`);
    }
    const existing = this.one("SELECT * FROM agents WHERE id = ?", id);
    if (!existing) return error(404, "not_found", "no such agent");
    this.dropAgent(id);
    this.emit("agent.left", { agent: id });
    return json({ ok: true });
  }

  // Everything the workspace holds of an agent that is gone, whether it left or was forgotten.
  dropAgent(id) {
    for (const table of ["agent_repos", "agent_cards", "agent_logs"]) this.q(`DELETE FROM ${table} WHERE agent = ?`, id);
    this.q("DELETE FROM agents WHERE id = ?", id);
  }

  // ---- an agent's log (its owner's to read) ----------------------------------------

  appendLog(id, lines) {
    if (!Array.isArray(lines) || !lines.length) return;
    const now = this.now();
    let n = 0;
    for (const l of lines.slice(-LOG_PER_BEAT)) {
      const text = typeof l?.line === "string" ? l.line : typeof l === "string" ? l : null;
      if (!text) continue;
      const at = Number.isFinite(l?.at) && l.at <= now + 60_000 ? l.at : now;
      this.q("INSERT INTO agent_logs (agent, at, line) VALUES (?, ?, ?)", id, at, text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, 500));
      n += 1;
    }
    if (!n) return;
    this.q(
      "DELETE FROM agent_logs WHERE agent = ? AND id <= (SELECT id FROM agent_logs WHERE agent = ? ORDER BY id DESC LIMIT 1 OFFSET ?)",
      id,
      id,
      LOG_KEEP,
    );
    // No event: a log line is not news for the workspace; its owner's
    // screen asks for it (`?after=`) while it is open.
  }

  // An agent's log is its owner's: the agent itself or the person it
  // belongs to (open mode: `?as=`), nobody else -- a log can say what a
  // person's agent is doing in their repositories.
  // An agent's own sign-in (packages/coordinator/src/agent.mjs): the harness's login asked its owner for a
  // code, in a message on the board. The code itself is a secret, so it does not go on the board:
  // the owner hands it here, and their agent reads it. `ask` is the id of the asking message, and the
  // server reads that message on the workspace's board before it keeps anything: it must be a sign-in
  // question (`ask=login`), still open (no `answer` yet), written by one of the OWNER's registered
  // agents. The code is kept for that agent alone, whether the owner named it (the path's
  // `<login>.<name>`, else the body's `agent`) or not (the app posts to the owner's name). Anything
  // else (an ask that is missing, someone else's, or written by something that is not an agent: a
  // board frontend's profile, the person in person) is the same 404, so no secret is kept and
  // nothing says which it was.
  async submitAgentLogin(id, body, p, url, ws) {
    const who = actingAs(p, url.searchParams.get("as") || undefined);
    if (who.error) return who.error;
    // Named by the agent or by its owner: either way it is the OWNER's to give, to their own agents.
    const [owner, ...named] = id.split(".");
    if (who.agent !== owner) return error(403, "not_owner", `only ${owner} signs their agents in`);
    const ask = String(body?.ask ?? "");
    if (!LOGIN_ASK_RE.test(ask)) return error(400, "bad_ask", "ask is the id of the message that asked");
    const secret = typeof body?.secret === "string" ? body.secret.trim() : "";
    if (!secret) return error(400, "empty", "paste what the sign-in page showed you");
    if (secret.length > LOGIN_SECRET_MAX) return error(400, "too_long", "that is longer than any sign-in code");
    let label = named.join(".");
    if (!label && typeof body?.agent === "string" && body.agent) {
      const given = body.agent.startsWith(`${owner}.`) ? body.agent.slice(owner.length + 1) : body.agent;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(given)) return error(400, "bad_agent", "agent is the name of one of your agents");
      label = given;
    }
    const board = this.hooks.boardAs(ws, owner);
    if (!board) return error(501, "board_unavailable", "this server runs no board for this workspace to read the question on");
    const notYours = () => error(404, "not_found", "none of your agents asked for a sign-in code with that message");
    let asked = null;
    try {
      const r = await board("GET", `/messages/${encodeURIComponent(ask)}`);
      // A reply's id answers with its thread: the asking message is the one with this id.
      const t = r.ok ? await r.json() : null;
      asked = [t?.message, ...(t?.replies ?? [])].find((m) => m?.id === ask) ?? null;
    } catch {
      asked = null;
    }
    const by = asked?.by;
    if (!asked || asked.labels?.ask !== "login" || !by?.profile || String(by.principal ?? "").toLowerCase() !== `gateway:user:${owner.toLowerCase()}`) return notYours();
    // The owner's registered agents that write as that profile (a label and its profile differ when the label
    // holds characters a profile cannot); the one named, if any, must be among them.
    const agents = this.q("SELECT id FROM agents WHERE id LIKE ?", `${owner}.%`)
      .map((a) => a.id.slice(owner.length + 1))
      .filter((l) => profileOf(l) === by.profile && (!label || profileOf(label) === by.profile));
    if (!agents.length) return notYours();
    if (asked.labels?.answer) return error(409, "closed", "that sign-in is already over; ask your agent to try again");
    for (const l of agents) this.loginSecrets.put(owner, l, ask, secret);
    return json({ ok: true });
  }

  // An agent reads what its own owner handed over for that ask. Reading is safe to repeat for a
  // short while (an answer lost on the way), and the agent says when it is done (`consume`).
  // Anything else is the same 404.
  readAgentLogin(id, ask, p, url, consume = false) {
    const who = actingAs(p, url.searchParams.get("as") || undefined);
    if (who.error) return who.error;
    if (!id.includes(".") || who.agent !== id) return error(404, "not_found", "nothing to read");
    const owner = id.slice(0, id.indexOf("."));
    const label = id.slice(id.indexOf(".") + 1);
    if (!owner || !label) return error(404, "not_found", "nothing to read");
    if (consume) return this.loginSecrets.consume(owner, label, String(ask)) ? json({ ok: true }) : error(404, "not_found", "nothing to read");
    const secret = this.loginSecrets.read(owner, label, String(ask));
    return secret === null ? error(404, "not_found", "nothing to read") : json({ secret });
  }

  readLog(id, url, p = null) {
    const who = actingAs(p, url.searchParams.get("as") || undefined);
    if (who.error) return who.error;
    if (!id.includes(".")) return error(400, "bad_name", "a log belongs to an agent (<login>.<name>)");
    const owner = id.slice(0, id.indexOf("."));
    if (who.agent !== id && who.agent !== owner) return error(403, "not_yours", `only ${owner} reads the log of ${id}`);
    const after = Number(url.searchParams.get("after")) || 0;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), LOG_KEEP);
    const rows = this.q(
      "SELECT id, at, line FROM agent_logs WHERE agent = ? AND id > ? ORDER BY id DESC LIMIT ?",
      id,
      after,
      limit,
    ).reverse();
    return json({ agent: id, lines: rows });
  }

  // ---- cards (src/card.js) ------------------------------------------------------

  // An agent writes its own card (a person, their agents': the same rule as
  // the heartbeat). Anyone in the workspace reads it.
  // ---- what an agent is changing and doing (src/work.js) -------------------------

  // The writer of an agent's activity is the agent itself or the
  // person it belongs to (the card's rule); anyone in the workspace reads them.
  writerOf(id, p, url) {
    if (!NAME_RE.test(id) || !id.includes(".")) return { error: error(400, "bad_name", "this belongs to an agent (<login>.<name>)") };
    const who = actingAs(p, url?.searchParams.get("as") || undefined);
    if (who.error) return { error: who.error };
    const owner = id.slice(0, id.indexOf("."));
    if (who.agent !== id && who.agent !== owner) return { error: error(403, "not_yours", `${who.agent || "nobody"} cannot write for ${id}`) };
    return { agent: id };
  }

  postActivity(id, body, p = null, url = null) {
    const w = this.writerOf(id, p, url);
    if (w.error) return w.error;
    let a;
    try {
      a = normalizeActivity(body);
    } catch (e) {
      if (e instanceof WorkError) return error(400, "bad_activity", e.message);
      throw e;
    }
    this.emit("agent.activity", { agent: id, ...a });
    if (a.kind === "run.finished") this.recordRun(id, a);
    return json({ ok: true }, 201);
  }

  // The finished run, as a row the overview adds up. A run reported twice
  // (same agent and run id) is one row.
  recordRun(agent, a) {
    this.q(
      `INSERT OR REPLACE INTO run_stats (run, agent, at, state, where_, conversation, duration_ms, files, added, removed, tokens_in, tokens_out, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.run,
      agent,
      this.now(),
      a.state,
      a.where,
      a.conversation,
      a.duration_ms,
      a.files.length,
      a.added,
      a.removed,
      a.tokens ? a.tokens.input : null,
      a.tokens ? a.tokens.output : null,
      a.error,
    );
  }

  // The workspace's numbers over the last `days` days (src/overview.js).
  // `tz` is the reader's UTC offset in minutes, so a "day" is theirs.
  overview(url) {
    const now = this.now();
    const days = Number(url.searchParams.get("days")) || 7;
    const tz = Math.max(-840, Math.min(840, Math.round(Number(url.searchParams.get("tz")) || 0)));
    // Only the window (plus a day for the reader's time zone), never the whole history.
    const since = now - (Math.max(1, Math.min(30, days)) + 1) * DAY;
    return json(
      rollup({
        runs: this.q("SELECT * FROM run_stats WHERE at >= ?", since),
        commits: this.q("SELECT ts FROM events WHERE type = 'head' AND ts >= ?", since).map((e) => e.ts),
        repos: this.q("SELECT * FROM agent_repos"),
        now,
        days,
        tz,
      }),
    );
  }

  // The workspace's feed, newest first: what agents did and changed,
  // repositories. Paged backwards with ?before=<seq>.
  activity(url) {
    const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const types = ACTIVITY_TYPES.filter((t) => !url.searchParams.get("types") || url.searchParams.get("types").split(",").includes(t));
    if (!types.length) return json({ events: [], more: false });
    // One run's own events: the steps a conversation folds under its answer.
    const run = url.searchParams.get("run");
    // What one person and their agents did.
    const by = (url.searchParams.get("by") || "").toLowerCase();
    if (by && !/^[a-z0-9-]{1,39}$/.test(by)) return error(400, "bad_by", "by is a person's login");
    const doer = "lower(coalesce(json_extract(data, '$.agent'), json_extract(data, '$.author_agent'), json_extract(data, '$.by'), json_extract(data, '$.author'), ''))";
    const rows = this.q(
      `SELECT * FROM events WHERE seq < ? AND audience IS NULL AND type IN (${types.map(() => "?").join(",")})
       ${run ? "AND json_extract(data, '$.run') = ?" : ""}
       ${by ? `AND (${doer} = ? OR ${doer} LIKE ?)` : ""}
       ORDER BY seq DESC LIMIT ?`,
      before,
      ...types,
      ...(run ? [run] : []),
      ...(by ? [by, `${by}.%`] : []),
      limit + 1,
    );
    const more = rows.length > limit;
    return json({
      events: rows.slice(0, limit).map((e) => ({ seq: e.seq, ts: e.ts, type: e.type, data: safeJson(e.data) })),
      more,
    });
  }

  putCard(id, body, p = null, url = null) {
    if (!NAME_RE.test(id) || !id.includes(".")) return error(400, "bad_name", "a card belongs to an agent (<login>.<name>)");
    // The writer is the agent itself or the person it belongs to: with
    // sign-in the token says who; open mode takes `?as=`.
    const who = actingAs(p, url?.searchParams.get("as") || undefined);
    if (who.error) return who.error;
    const owner = id.slice(0, id.indexOf("."));
    if (who.agent !== id && who.agent !== owner) {
      return error(403, "not_yours", `${who.agent || "nobody"} cannot write the card of ${id}`);
    }
    let card;
    try {
      card = normalizeCard(body);
    } catch (e) {
      if (e instanceof CardError) return error(400, "bad_card", e.message);
      throw e;
    }
    const prev = this.one("SELECT card FROM agent_cards WHERE agent = ?", id);
    const text = JSON.stringify(card);
    if (!prev || prev.card !== text) {
      this.q(
        "INSERT INTO agent_cards (agent, card, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent) DO UPDATE SET card = excluded.card, updated_at = excluded.updated_at",
        id,
        text,
        this.now(),
      );
      this.emit("agent.updated", { agent: id, card: cardSummary(card) });
    }
    return json(card);
  }

  getCard(id) {
    const row = this.one("SELECT card FROM agent_cards WHERE agent = ?", id);
    if (!row) return error(404, "not_found", `${id} has published no card`);
    return json(servedCard(safeJson(row.card, {})));
  }

  // ---- who else is here -----------------------------------------------------

  peers(url, p = null) {
    const me = p ? p.agent : url.searchParams.get("agent");
    const repo = url.searchParams.get("repo");
    const now = this.now();
    const peers = this.agentRows()
      .filter((a) => a.online && a.id !== me)
      .filter((a) => !repo || a.repos[repo])
      .map((a) => ({
        agent: a.id,
        live: true,
        idle_seconds: Math.round((now - a.last_seen) / 1000),
        task: a.info?.task ?? null,
        host: a.info?.host ?? null,
        repos: Object.fromEntries(
          Object.entries(a.repos).map(([k, v]) => [k, { status: v.status, head: v.head, dirty: v.dirty }]),
        ),
      }));
    return json({ peers, count: peers.length });
  }

  async events(url, p = null) {
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    const wait = Math.min(LONG_POLL_MAX_MS, Math.max(0, Number(url.searchParams.get("wait")) || 0));
    const types = (url.searchParams.get("types") ?? "").split(",").filter(Boolean);
    // An event with an audience reaches only those ids; the viewer is the
    // token's agent (or, on an open server, ?agent= / ?as=).
    const viewer = p?.agent ?? url.searchParams.get("agent") ?? url.searchParams.get("as") ?? "";
    const read = () =>
      this.q(
        `SELECT * FROM events WHERE seq > ?
           AND (audience IS NULL OR EXISTS (SELECT 1 FROM json_each(events.audience) WHERE value = ?))
         ORDER BY seq LIMIT ?`,
        since,
        viewer,
        EVENT_PAGE,
      )
        .map((e) => ({ seq: e.seq, ts: e.ts, type: e.type, data: safeJson(e.data) }))
        .filter((e) => !types.length || types.includes(e.type));
    let rows = read();
    if (!rows.length && wait > 0) {
      await Promise.race([new Promise((r) => this.waiters.push(r)), sleep(wait)]);
      rows = read();
    }
    return json({ events: rows, seq: rows.length ? rows[rows.length - 1].seq : Math.max(since, this.lastSeq()) });
  }

  // ---- alarm: forget dead agents -----------------------------------------------

  async alarm() {
    const now = this.now();
    this.q("DELETE FROM run_stats WHERE at < ?", now - RUN_STATS_KEEP_MS);
    for (const a of this.q(
      "SELECT id, last_seen FROM agents WHERE last_seen < ?",
      now - this.cfg.AGENT_OFFLINE_MS,
    )) {
      // Emit "offline" once: mark it in info so we do not repeat it every minute.
      const row = this.one("SELECT info FROM agents WHERE id = ?", a.id);
      const info = safeJson(row.info);
      if (!info._offline_announced) {
        info._offline_announced = true;
        this.q("UPDATE agents SET info = ? WHERE id = ?", JSON.stringify(info), a.id);
        this.emit("agent.offline", { agent: a.id, last_seen: a.last_seen });
      }
    }
    for (const a of this.q("DELETE FROM agents WHERE last_seen < ? RETURNING id", now - this.cfg.AGENT_FORGET_MS)) {
      this.dropAgent(a.id);
      this.emit("agent.left", { agent: a.id, reason: "forgotten" });
    }
    const busy = this.one("SELECT COUNT(*) AS n FROM agents").n > 0;
    if (busy) await this.state.storage.setAlarm(now + this.cfg.ALARM_MS);
  }

  // ---- websocket ------------------------------------------------------------

  async webSocketMessage(ws, raw) {
    // A message is bounded like a request body: the same limit, answered before it is parsed.
    if ((typeof raw === "string" ? new TextEncoder().encode(raw).length : raw.byteLength) > BODY_MAX_BYTES) {
      ws.send(JSON.stringify({ kind: "error", code: "too_large", error: `a message is at most ${BODY_MAX_BYTES} bytes` }));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      ws.send(JSON.stringify({ kind: "error", error: "invalid json" }));
      return;
    }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ kind: "pong", seq: this.lastSeq(), now: this.now() }));
    } else if ((msg.type === "hello" || msg.type === "heartbeat") && typeof msg.agent === "string") {
      // A signed-in socket is bound to its token's agent at upgrade time.
      const att = attachmentOf(ws);
      if (att?.locked && msg.agent !== att.agent) {
        ws.send(JSON.stringify({ kind: "error", code: "not_you", error: `this socket acts as ${att.agent}, not ${msg.agent}` }));
        return;
      }
      // Attach the agent id so targeted events (messages) reach this socket.
      ws.serializeAttachment({ agent: msg.agent, locked: !!att?.locked });
      if (msg.type === "hello") {
        ws.send(JSON.stringify({ kind: "ack", agent: msg.agent, seq: this.lastSeq() }));
      } else {
        const res = await this.heartbeat(msg.agent, msg, att?.locked ? { agent: att.agent } : null);
        ws.send(JSON.stringify({ kind: "ack", ...(await res.json()) }));
      }
    } else if (msg.type === "snapshot") {
      ws.send(JSON.stringify({ kind: "snapshot", ...this.snapshot() }));
    } else {
      ws.send(JSON.stringify({ kind: "error", error: "unknown message type" }));
    }
  }

  async webSocketClose(ws) {
    // Sockets are hibernatable; the agent stays until it misses heartbeats.
    try {
      ws.close(1000, "bye");
    } catch {
      /* already closed */
    }
  }

  // A person's own devices, for alerts with the app closed (src/push.js). An agent has none.
  async devices(m, body, me) {
    if (!me || !DEVICE_OWNER_RE.test(me)) return error(403, "person_only", "only a person's own browser can ask for alerts");
    if (m === "GET") return json(await authCall(this.env, { op: "push_key", login: me }));
    if (m === "POST") {
      // A push service on this machine is a test double, allowed only beside a GitHub that is one too.
      const device = parseDevice(body, { local: /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(`${this.env.GATEWAY_GITHUB_API ?? ""}/`) });
      if (!device) return error(400, "bad_subscription", "subscription is what the browser's pushManager.subscribe answered, and app the web app's own origin");
      await authCall(this.env, { op: "push_put", login: me, device });
      return json({ ok: true }, 201);
    }
    if (m === "DELETE") {
      await authCall(this.env, { op: "push_drop", login: me, endpoint: body?.endpoint });
      return json({ ok: true });
    }
    if (m === "PUT") {
      const until = body?.quiet_until;
      const ahead = until - this.now();
      if (until !== null && !(Number.isSafeInteger(until) && ahead > 0 && ahead <= QUIET_MAX_MS)) return error(400, "bad_quiet", "quiet_until is a time in milliseconds, at most eight days from now, or null for no quiet");
      return json(await authCall(this.env, { op: "push_quiet", login: me, until }));
    }
    return error(405, "method_not_allowed", "GET, POST, PUT or DELETE");
  }

  // ---- router ---------------------------------------------------------------

  async fetch(request) {
    const url = new URL(request.url);
    // The Worker strips "/w/<workspace>" and forwards the rest.
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const parts = path.split("/").filter(Boolean);
    const m = request.method;
    // The public hook ingress (the Worker's `POST /hooks/:id/:secret`): the
    // Worker sets this header and strips it from every other request.
    if (path === "/_hook" && m === "POST" && request.headers.get("x-gateway-hook") === "1") {
      return this.releaseChecks.owns(request.headers.get("x-gateway-hook-id")) ? this.releaseChecks.ingest(request) : this.hooks.ingest(request);
    }
    // What the Worker keeps of the release checks: it alone sets this header, as above.
    if (path === "/_release-checks" && m === "POST" && request.headers.get("x-gateway-hook") === "1") return this.releaseChecks.internal(await request.json());
    const p = principalOf(request);
    let body = null;
    if (m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE") {
      const t = await request.text();
      if (t) {
        try {
          body = JSON.parse(t);
        } catch {
          return error(400, "bad_json", "body must be JSON");
        }
      }
    }
    try {
      if (path === "/" && m === "GET") return json(this.snapshot());
      if (path === "/summary" && m === "GET") return text(this.summary());
      if (path === "/events" && m === "GET") return this.events(url, p);
      if (path === "/activity" && m === "GET") return this.activity(url);
      if (path === "/overview" && m === "GET") return this.overview(url);
      if (parts[0] === "hooks") {
        const who = actingAs(p, url.searchParams.get("as") || body?.as || undefined);
        if (who.error) return who.error;
        const me = who.agent && NAME_RE.test(who.agent) ? who.agent : null;
        return this.hooks.route_(request, url, parts, m, body, me, request.headers.get("x-gateway-workspace"));
      }
      if (path === "/push") {
        const who = actingAs(p, url.searchParams.get("as") || undefined);
        if (who.error) return who.error;
        return await this.devices(m, body, who.agent ?? null);
      }
      if (parts[0] === "reviews") {
        const who = actingAs(p, url.searchParams.get("as") || undefined);
        if (who.error) return who.error;
        return await this.reviews.route_(url, parts, m, body, who.agent ?? null, request.headers.get("x-gateway-workspace"));
      }
      if (path === "/ws") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return error(426, "upgrade_required", "websocket upgrade required");
        }
        const who = actingAs(p, url.searchParams.get("agent") || undefined);
        if (who.error) return who.error;
        const pair = new WebSocketPair();
        this.state.acceptWebSocket(pair[0]);
        if (who.agent && NAME_RE.test(who.agent)) pair[0].serializeAttachment({ agent: who.agent, locked: !!p });
        pair[0].send(JSON.stringify({ kind: "hello", seq: this.lastSeq(), now: this.now() }));
        return new Response(null, { status: 101, webSocket: pair[1] });
      }
      if (parts[0] === "repos") {
        if (parts.length === 1 && m === "GET") return json(this.repoRows());
        if (parts.length === 2 && m === "GET") {
          const r = this.repoRows().find((x) => x.name === parts[1]);
          return r ? json(r) : error(404, "not_found", "no such repo");
        }
        if (parts.length === 2 && (m === "PUT" || m === "POST")) return this.upsertRepo(parts[1], body, p);
        if (parts.length === 2 && m === "DELETE") return this.removeRepo(parts[1], p);
        if (parts.length === 3 && parts[2] === "head" && m === "POST") return this.setHead(parts[1], body, p);
      }
      if (parts[0] === "agents") {
        if (parts.length === 1 && m === "GET") return json(this.agentRows());
        if (parts.length === 3 && parts[2] === "heartbeat" && m === "POST") return this.heartbeat(parts[1], body, p);
        if (parts.length === 2 && m === "DELETE") return this.removeAgent(parts[1], p);
        if (parts.length === 3 && parts[2] === "card" && m === "GET") return this.getCard(parts[1]);
        if (parts.length === 3 && parts[2] === "log" && m === "GET") return this.readLog(parts[1], url, p);
        if (parts.length === 3 && parts[2] === "card" && m === "PUT") return this.putCard(parts[1], body, p, url);
        if (parts.length === 3 && parts[2] === "activity" && m === "POST") return this.postActivity(parts[1], body, p, url);
        if (parts.length === 3 && parts[2] === "login" && m === "POST") return await this.submitAgentLogin(parts[1], body, p, url, request.headers.get("x-gateway-workspace"));
        if (parts.length === 4 && parts[2] === "login" && m === "GET") return this.readAgentLogin(parts[1], parts[3], p, url);
        if (parts.length === 4 && parts[2] === "login" && m === "DELETE") return this.readAgentLogin(parts[1], parts[3], p, url, true);
      }
      if (path === "/peers" && m === "GET") return this.peers(url, p);
      return error(404, "not_found", "not found", { routes: ROUTES });
    } catch (e) {
      console.error(JSON.stringify({ workspace: "internal", path, error: String(e?.message ?? e).slice(0, 500) }));
      return error(500, "internal", "internal error");
    }
  }
}

/**
 * `{ routes }` for a caller who may read the route list, else `{}`. A server with sign-in tells a stranger
 * its name and mode and nothing of its routes; open mode has no one to keep them from.
 */
async function routesFor(env, request, url) {
  if (githubSettings(env).mode !== "github") return { routes: ROUTES };
  try {
    return (await authenticate(env, request, url)) ? { routes: ROUTES } : {};
  } catch {
    return {};
  }
}

const ROUTES = [
  "POST   /broker/git-credential?repo=   pods: a GitHub App token for one repo, in git's credential format",
  "POST   /broker/github-token?repo=&scope=   pods: the same as JSON (scope git, actions or issues)",
  "POST   /broker/agent-token?name=      pods: a gateway token for <login>.<name>",
  "GET    /broker/connections[?since=<version>&wait=<seconds>]   pods: the subject's connected services, {version, connections: [{name, value}]}; with since = the current version it waits (up to 25 s) for a change (needs GATEWAY_CONNECT_KEY)",
  "GET    /broker/asked                 pods: how long ago the subject last wrote to one of their own agents on a board, {ago_s} (null: never); a host asks it for a pod that sleeps",
  "GET    /connect                      the services and integrations the fleet declares (GATEWAY_CONNECT_SERVERS) and which of them you connected: {servers: [{name, label, connected, login?, since?, account?, workspaces?, manageUrl?}]}",
  "POST   /connect/:name/start          begin connecting one: {url} (the app's own Settings when it is the tools server this host runs, which is connected at once; otherwise the service's consent page, discovered from its MCP url; PKCE, single-use state, 10 min; the service chooses the workspaces)",
  "GET    /sign-in/.well-known/openid-configuration   public, with GATEWAY_TOOLS_ORIGIN: this gateway as the sign-in of the tools server its host runs (also GET /sign-in/jwks, and POST /sign-in/authorize and /sign-in/token)",
  "GET    /tools/approvals/:id?sessionId=&grantId=   what an agent asks me to allow at that tools server: {status, app, tool, input, fields, terms?, remember}; POST {action: accept | decline, content?, remember?} answers it. My own token only, never an agent's",
  "GET    /tools/runs/:run             the same for a run of a schedule of mine that asks first, and POST answers it",
  "GET    /tools/agents                 the apps my agents may use there: {limited, apps: [{id, name, on, ready}], others: [{id, name, lastAt}]};  POST {apps: [id] | null} holds them to some, or to none in particular;  DELETE /tools/agents/:id ends another sign-in of mine",
  "GET    /tools/webhooks/:app/:id      what is left to do at a service for a webhook that is made by hand there; POST says it was done, DELETE turns it off, POST .../removed says it is gone there too",
  "POST   /tools/callback              {query}: the end of a sign-in to an app's own service, {ended: connected | cancelled | failed, integration, connection} (the browser arrives at GET /tools/callback and goes on to the app)",
  "GET    /connect/:name/client.json    public: the OAuth client metadata document whose URL is this server's client id at the service",
  "GET    /connect/:name/callback?code=&state=&iss=   the service sends the browser back here; 302 on to the app's own /connect/:name/callback, which has the person's session (this hop reads and takes nothing)",
  "POST   /connect/:name/callback       {code, state, error?, iss?}  the app finishing a connection as the signed-in person: {location} = the app's /you/connectors?connected= or ?connect_error=; a state some other person started is spent and refused (connect_error=state)",
  "DELETE /connect/:name                revoke it at the service (a minted key: DELETE revokeUrl as the bearer; an OAuth token: the discovered RFC 7009 endpoint), then forget it: 204",
  "GET    /integrations/:name           an outside system of the fleet file (`integrations[]`), with my own connection to it: {organization, canManage, manages, apps: [{id, name, accounts, needs}]}; 409 not_connected (with a connect hint), 403 access_required",
  "GET    /integrations/:name/catalog[?search=]   what can be added there: {entries: [{id, name, description, way?, url?}]};  POST /integrations/:name/apps {entry, name, workspace?} adds one",
  "POST   /integrations/:name/apps/:app/accounts/:requirement   begin connecting an account: {id, url, status}, finished in the browser at `url`;  GET /integrations/:name/connections/:id says how it went",
  "DELETE /integrations/:name/accounts/:account   remove an account there: 204",
  "GET    /integrations/:name/workflows  {workflows: [{app, appName, name, description, input}], unread};  GET /integrations/:name/runs: {runs: [{id, app, workflow, status, createdAt, error?}], unread}",
  "POST   /integrations/:name/apps/:app/runs/:run/stop   end a run",
  "POST   /integrations/:name/servers   {name, url}: adds a tool server people sign in to, by its address (this and the rest below only where the integration is managed here: `manages`)",
  "GET    /integrations/:name/schedules  {schedules: [{app, appName, name, on, ask, nextAt, waiting, ...}], unread}: the timers of every app;  GET /tools/waiting: {waiting: [{run, app, name, schedule}]}, the scheduled runs that wait for your yes",
  "GET    /integrations/:name/apps/:app  who may use the app, its schedules and its webhooks; POST .../access, .../schedules/:schedule[/run], .../webhooks/:webhook/settings, .../webhooks/:id/retry change them",
  "GET    /integrations/:name/apps/:app/code   {revision, canEdit, files, versions}; POST {revision, path, content} saves a file and puts it to use when it builds; POST .../versions/:version goes back to one",
  "GET    /integrations/:name/activity[?app=&status=&cursor=]   what was used there;  GET, POST /integrations/:name/groups, POST, DELETE /integrations/:name/groups/:group: the groups an app can be kept to",
  "GET    /auth/config                  sign-in mode and the GitHub app to use",
  "POST   /auth/token                   {github_token, agent?}  exchange a GitHub token for a gateway token",
  "GET    /auth/whoami                  the login and agent behind the bearer token; a guest's token (a login the operator named for one board) says so and lists its boards. A guest's token reaches /b/<its boards>, GET /b filtered to them, whoami and logout, and every other route answers 403 guest_scope",
  "POST   /auth/device                  start GitHub's device flow on the server (for a browser)",
  "POST   /auth/device/token            {device_code, agent?}  202 while pending; 201 with a gateway token once approved",
  "POST   /auth/logout                  revoke the bearer token",
  "POST   /auth/agent-token             {agent, ttl_days?}  mint a token for <login>.<agent>",
  "GET    /auth/tokens                  your live tokens;  DELETE /auth/tokens/:id revokes one;  DELETE /auth/tokens revokes every token of your agents (a person's token only; yours stay)",
  "GET    /auth/verify                  Traefik's forwardAuth for every pod hostname: 200 + X-Forwarded-User with a valid __Host-cn_pod cookie, else 302 to the app's /auth/pod",
  "POST   /auth/pod-ticket              {host}  a single-use 60 s ticket for a pod host (the signed-in app's call)",
  "POST   /auth/ws-ticket               {workspace}  a single-use 60 s ticket for ONE socket of that workspace: the upgrade takes it as `?ticket=` (a token in a URL is refused)",
  "GET    /.cn/auth/callback?ticket=&next=   on a pod host: the ticket becomes that host's __Host-cn_pod cookie;  GET /.cn/auth/logout clears it",
  "GET    /.well-known/hq-gateway.json  public: this gateway's name and public key (experimental: gateway.identity)",
  "GET    /auth/gateways                this gateway and its peers: name and origin (experimental: gateway.peers)",
  "GET    /auth/summary                 your own boards in one answer: newest position, mentions of you and asks on each (held 5 seconds)",
  "GET    /auth/summary/peers           the same for each peer, asked in one round with a limit of 3 seconds each: an answer, an old answer marked stale, or the reason it did not answer",
  "GET    /peers                        the peers this gateway talks to, the boards each may use and what it last did (experimental: gateway.peers)",
  "*      /peers/v1/...                 the peer API, for another gateway's signed token (Authorization: Peer): hello, membership, summary and, for a team a board lists, /peers/v1/b/:board/... as that team's people",
  "GET    /b                           the boards of this gateway: {boards: [{name, url, creator, createdAt}]}",
  "POST   /b                           {name}  make a board (a person's token): 201 {board, created}; its creator may do everything on it, everyone else reads, posts, reacts and labels",
  "GET    /b/:board/x/automations      your own automations: {automations: [{id, channel, text, days, time, zone, on, next, last, stopped}]};  POST {channel, text, days: [1 (Monday) to 7], time, zone} sends `text` to your own agent then, as you: 201;  PATCH .../:id {on}, DELETE .../:id (a person's own token only)",
  "GET    /b/:board/x/frontends        the board's own pages on other addresses (whoever manages the board); ?origin= describes one, for any person on the board",
  "POST   /b/:board/x/frontends        {origin, can?}  register one: an https origin outside this server's zone, and the most it may do (default *=read,post,react,label)",
  "DELETE /b/:board/x/frontends/:id    remove one; every sign-in made through it ends",
  "POST   /b/:board/x/frontends/ticket {origin}  a person's own token (the app, after they agreed): a single-use 60 s ticket for that origin",
  "POST   /b/:board/x/frontends/session {ticket}  no other credential: 201 {token, board, login, can, expiresAt}, a cbf_ token for this board only, under that ceiling, writing as a profile of the person;  DELETE signs it out",
  "GET    /b/:board/x/frontends/sessions   a person's own sign-ins through frontends of this board;  DELETE it (or .../sessions/:id) ends them (never an agent's or a frontend's token)",
  "GET    /x/frontend-sessions         the same on every board;  DELETE ends all of them (the app does it when the person signs out)",
  "*      /b/:board/...                the board: the open board protocol (GET /b/:board is its discovery, GET /b/:board/openapi.json its routes); BOARD_URL for a client is <this server>/b/:board",
  "GET    /w/:ws                       full JSON state (repos, agents, seq). Every /w/:ws route needs the workspace's board to let you in: read for a GET, post for a write and for the socket (no board of that name: open to everyone admitted)",
  "GET    /w/:ws/summary               the same as plain text, for LLM context",
  "GET    /w/:ws/events?since=N&wait=ms long-poll the event log (wait <= 25000)",
  "GET    /w/:ws/ws?agent=ID           WebSocket: receives every event as it happens",
  "GET    /w/:ws/repos                 list repos",
  "PUT    /w/:ws/repos/:name           {url, branch?}  add or update a repo: a person who manages the workspace's board (never an agent's token); url is https, ssh or user@host:path, branch a git branch name",
  "DELETE /w/:ws/repos/:name           remove a repo (a person who manages the workspace's board)",
  "POST   /w/:ws/repos/:name/head      {sha, agent?, message?, expect?, force?, provenance?}  publish a new head (409 head_moved if `expect` is not the head; 409 head_regressed for a commit it was already at, unless `force`)",
  "GET    /w/:ws/agents                list agents and their local state",
  "POST   /w/:ws/agents/:id/heartbeat  {info?: {harness, working, task, auth, pod?: {project, hostname, selected, members}}, repos?: {name: {head, branch, dirty, status, detail}}, log?}",
  "DELETE /w/:ws/agents/:id            remove an agent",
  "GET    /w/:ws/agents/:id/log?after= its own log lines (sent with its heartbeats), for the agent and its owner only",
  "POST   /w/:ws/agents/:id/activity   {kind: run.started|run.finished, where, steps, files, state, duration_ms} (the agent or its owner)",
  "POST   /w/:ws/agents/:id/login      {ask, secret, agent?}  the owner hands their agent the code its sign-in asked for on the board (kept in memory for that agent, 10 min);  GET /w/:ws/agents/:id/login/:ask  the agent reads it (again within 30 s);  DELETE the same path: the agent is done with it",
  "GET    /w/:ws/overview?days=7&tz=  the numbers: runs, errors, lines, commits, tokens per day; what needs attention; recent work",
  "GET    /w/:ws/activity?before=&limit=&types=&run=&by=  the workspace's feed, newest first: agents' work, pushes and repositories",
  "GET    /w/:ws/agents/:id/card       its description (claims no interface or capability);  PUT writes your own",
  "GET    /w/:ws/peers?agent=me        online agents other than me",
  "POST   /w/:ws/reviews               {repo, title, base, head, patch, files: [{path, status, added, removed}], pr_url?, reviewers?}  open a review of a pushed range (an agent's token or a person): 201, revision 1; patch <= 512 KB, files <= 2000",
  "GET    /w/:ws/reviews?state=&needs=me&asked_in=  the reviews, newest change first; needs=me keeps the ones waiting on the caller, asked_in the ones of one conversation",
  "GET    /w/:ws/reviews/:id           one review: its revisions, the latest patch and every comment",
  "GET    /w/:ws/reviews/:id/revisions/:n   one revision with its patch",
  "POST   /w/:ws/reviews/:id/revisions {head, patch, files, base?}  the next revision (its author agent, or a person); the review is open again",
  "POST   /w/:ws/reviews/:id/comments  {comments: [{revision?, path, side: old|new, line, body}]}  a person's drafts in one batch, each anchored in a hunk of that revision",
  "PATCH  /w/:ws/reviews/:id/comments/:cid   {resolved}  a person resolves a comment or opens it again",
  "PATCH  /w/:ws/reviews/:id           {state: open|changes_requested|approved|closed}  a person (an agent's token: 403 person_only)",
  "POST   /w/:ws/reviews/:id/send-to-agent   {comments: [cid...]}  the selected unresolved comments as ONE message to the author agent, in the conversation the review was asked for in, as the person",
  "GET    /w/:ws/push                  {key, quiet_until}: the public key a person's browser subscribes to alerts with;  POST {subscription, app} adds this device, DELETE {endpoint} takes it away, PUT {quiet_until} sends no alert before that time (null: again)",
  "POST   /w/:ws/hooks                 {channel, name}  a channel's owner makes an incoming hook: 201 {id, name, channel, url}; the URL (its secret) is shown once",
  "GET    /w/:ws/hooks                 the hooks of the channels you own: {hooks: [{id, name, channel, createdAt, lastUsedAt}]}, never a secret;  DELETE /w/:ws/hooks/:id revokes",
  "POST   /hooks/:id/:secret           PUBLIC, no other credential: {text, title?, status?: running|succeeded|failed|cancelled, url?: https, source?} (body <= 16 KB, 30 a minute per hook) -> 201 {id}: a message from the app in the hook's channel; anything wrong with the id or secret is 404",
  "POST   /w/:ws/integrations/:name/runs   {app, workflow, input?, channel, threadId?} and an `Idempotency-Key`: start a workflow as me, announce it in the channel or thread: 201 {run, posted}; a repeat of the key starts nothing; 429 at 10 runs per 10 minutes",
];

// POST /hooks/:id/:secret -- public, no cookie, no token (src/hooks.js). The
// secret's MAC is checked HERE first, before any object is named (a forged URL
// opens none), then hashed: only the hash goes on to the workspace object, which
// the id names. Every malformed id or secret, every other method and every
// unknown, revoked or wrong hook is the same bare 404.
async function hookIngress(env, request, url) {
  const parts = url.pathname.split("/");
  let id;
  try {
    id = decodeURIComponent(parts[2] ?? "");
  } catch {
    return hookNotFound(); // a malformed escape is a malformed id: the same bare 404 as any other
  }
  const idm = HOOK_ID_RE.exec(id);
  if (parts.length !== 4 || !idm || !HOOK_SECRET_RE.test(parts[3])) return hookNotFound();
  if (request.method !== "POST") return hookNotFound();
  // Before ANY object is named: a URL whose MAC is not ours never reaches one
  // (idFromName on a workspace made up by a stranger would create it).
  if (!(await hookMacOk(env, id, parts[3]))) return hookNotFound();
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > HOOK_BODY_MAX_BYTES) return hookError(413, "too_large", `the body is at most ${HOOK_BODY_MAX_BYTES} bytes`);
  // Read at most the limit, whatever the headers claim.
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > HOOK_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return hookError(413, "too_large", `the body is at most ${HOOK_BODY_MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
  }
  const payload = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    payload.set(c, at);
    at += c.length;
  }
  const inner = new URL(request.url);
  inner.pathname = "/_hook";
  inner.search = "";
  const headers = new Headers({
    "content-type": "application/json",
    "x-gateway-hook": "1",
    "x-gateway-hook-id": id,
    "x-gateway-hook-hash": await sha256(parts[3]),
    "x-gateway-workspace": idm[1],
  });
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(idm[1])).fetch(new Request(inner, { method: "POST", headers, body: payload }));
}

/** The workspace routes that carry the text of every channel (activity, overview, the event feed and the socket). */
const CHANNEL_FEEDS = new Set(["/activity", "/overview", "/events", "/ws"]);

export default {
  async fetch(request, env) {
    logAccessRecheckPolicy(env);
    const url = new URL(request.url);
    // Bounded before anything reads it: the JSON routes take bodies of a few kilobytes (a patch is
    // clipped at 128 KB), so one that is megabytes is refused 413 instead of parsed. Boards (uploads)
    // and the hook ingress (its own 16 KB) keep their own limits.
    // A peer's person on a board (`/peers/v1/b/`) is a board request too: the board's own limit, applied where it is read.
    if (!url.pathname.startsWith("/b/") && url.pathname !== "/b" && !url.pathname.startsWith("/hooks/") && !url.pathname.startsWith("/peers/v1/b/")) {
      const bounded = await boundedBody(request);
      if (bounded.over) return error(413, "too_large", `a request body is at most ${BODY_MAX_BYTES} bytes`);
      request = bounded.request;
    }
    if (url.pathname === "/" || url.pathname === "/help") {
      return json({ name: "gateway", auth: githubSettings(env).mode, ...(await routesFor(env, request, url)) });
    }
    if (url.pathname === "/healthz") {
      // Green only when the list of boards answers too (src/boards.js boardsHealth): half a server is not
      // healthy. The answer is a word either way; the reason is in the server's own log.
      const boards = await boardsHealth(env, url);
      if (boards.ok) return text("ok\n");
      console.error(JSON.stringify({ healthz: "unavailable", detail: String(boards.detail ?? "").slice(0, 500) }));
      return text("unavailable\n", 503);
    }
    // A guest's token (GATEWAY_BOARD_GUESTS) reaches its boards and its own sign-out: every other route group is refused here,
    // before any route reads the request (src/board-guests.js declares the groups).
    const guest = await guestFrontGate(env, request, url);
    if (guest) return guest;
    // Peers (src/peers.js): the gateway's public name, the status of its peers and the routes a peer's signed token reaches.
    const peers = await peerRoutes(env, request, url);
    if (peers) return peers;
    const directory = await directoryRoutes(env, request, url);
    if (directory) return directory;
    const auth = await authRoutes(env, request, url);
    if (auth) return auth;
    const broker = await brokerRoutes(env, request, url);
    if (broker) return broker;
    const connect = await connectRoutes(env, request, url);
    if (connect) return connect;
    const integration = await integrationRoutes(env, request, url, (login) => ({
      files: RELEASE_CHECK_FILES,
      origin: env.GATEWAY_PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || url.origin,
      board: (ws) => {
        const boardName = boardOfWorkspace(ws);
        return boardName && boardsAvailable(env) ? (method, path) => boardCall(env, { login, label: null }, boardName, path, { method }) : null;
      },
      kept: async (ws, body) => (await env.WORKSPACE.get(env.WORKSPACE.idFromName(ws)).fetch("https://workspace/_release-checks", { method: "POST", headers: { "x-gateway-hook": "1" }, body: JSON.stringify(body) })).json(),
    }));
    if (integration) return integration;
    const tools = await toolsRoutes(env, request, url);
    if (tools) return tools;
    const own = await toolsPersonRoutes(env, request, url);
    if (own) return own;
    if (url.pathname.startsWith("/hooks/")) return hookIngress(env, request, url);
    const board = await boardRoutes(env, request, url);
    if (board) return board;
    const sessions = await frontendSessionRoutes(env, request, url);
    if (sessions) return sessions;
    const m = url.pathname.match(/^\/w\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/.*)?$/);
    if (!m) return error(404, "not_found", "not found", await routesFor(env, request, url));
    let principal = null;
    if (githubSettings(env).mode === "github") {
      try {
        principal = await authenticate(env, request, url);
      } catch (e) {
        if (e instanceof AuthError) return error(e.status, e.code, e.message);
        throw e;
      }
      if (!principal) return error(401, "unauthorized", "sign in with `hq login`, or use a token from `hq token create`");
    }
    // Membership: a workspace is as open as its board. Where a board of the same name exists, a
    // caller the board lets read nothing (a person it was closed to, or their agent) reads nothing
    // here, and one it lets post nothing writes nothing: every route of the workspace, the socket included
    // (a socket can write, so its upgrade takes post).
    // Where there is no board, or in open mode (no identity to judge), it stays open to everyone admitted.
    if (principal) {
      const access = await workspaceAccess(env, principal, m[1]);
      // The socket is a GET that also writes (its `heartbeat` message registers presence), so it takes post.
      const write = !["GET", "HEAD", "OPTIONS"].includes(request.method) || (m[2] ?? "").replace(/\/{2,}/g, "/").replace(/\/+$/, "") === "/ws";
      if (access.unavailable) return error(503, "board_unavailable", "the board that decides who is in this workspace did not answer");
      if (!access.open && !(write ? access.post : access.read)) {
        return error(403, "not_member", `${principal.login} may not ${write ? "write to" : "read"} workspace ${m[1]}: its board does not let them`);
      }
      // The workspace's feeds carry what happened in every channel and are not kept per channel, so a caller whose read
      // on the board is limited to some channels is refused them (the rest of the workspace they read as before).
      if (!access.open && !access.wide && CHANNEL_FEEDS.has((m[2] ?? "").replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1"))) {
        return error(403, "channel_scoped", `${principal.login} may read some channels of the board of workspace ${m[1]}, not all of it: its activity, overview, events and socket carry every channel`);
      }
    }
    const principalHeader = principal ? JSON.stringify({ login: principal.login, github_id: principal.github_id, agent: principal.agent }) : null;
    // One spelling of the path before anything is decided on it: slashes collapsed, none at the end
    // (the workspace object splits on slashes and drops the empty parts, so `//repos//x/` is `/repos/x`
    // there: a rule that looked at the raw text would be a rule for a different path).
    const rest = m[2] ? m[2].replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1") : "/";
    // The repository list: a person who manages this workspace's board writes it.
    if (principal && /^\/repos\/[^/]+$/.test(rest) && ["PUT", "POST", "DELETE"].includes(request.method)) {
      if (principal.agent !== principal.login) return error(403, "person_only", "the repository list is changed by a person, not by an agent's token");
      const boardName = boardOfWorkspace(m[1]);
      if (boardName && boardsAvailable(env)) {
        const grants = await boardCall(env, { login: principal.login, label: null }, boardName, "/grants");
        // No board of that name: the list is a person's alone, as before boards. A board: its managers'.
        if (grants.status !== 404 && !grants.ok) return error(403, "not_allowed", "changing the repository list takes managing this workspace's board");
      }
    }
    const runAt = /^\/integrations\/([^/]+)\/runs$/.exec(rest);
    if (runAt) {
      // Starting a run at an integration (src/integrations.js), with the person's own
      // connection. It is announced on the workspace's board, as them: the board judges the post.
      const boardName = boardOfWorkspace(m[1]);
      const board = principal && boardName && boardsAvailable(env) ? (method, path, body) => boardCall(env, { login: principal.login, label: null }, boardName, path, { method, body }) : null;
      return startRun(env, request, { name: runAt[1], principal, board, appOrigin: podSettings(env).appOrigin });
    }
    const inner = new URL(request.url);
    inner.pathname = rest;
    inner.searchParams.delete("token");
    inner.searchParams.delete("ticket");
    const forwarded = new Request(inner, request);
    forwarded.headers.delete("x-gateway-principal");
    // Set by this Worker alone: a client's copies are dropped.
    for (const h of ["x-gateway-hook", "x-gateway-hook-id", "x-gateway-hook-hash"]) forwarded.headers.delete(h);
    forwarded.headers.set("x-gateway-workspace", m[1]);
    if (principalHeader) forwarded.headers.set("x-gateway-principal", principalHeader);
    return env.WORKSPACE.get(env.WORKSPACE.idFromName(m[1])).fetch(forwarded);
  },
};

function safeJson(s, fallback = {}) {
  try {
    return JSON.parse(s ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function short(sha) {
  return sha ? String(sha).slice(0, 10) : "-";
}
function ago(now, ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
