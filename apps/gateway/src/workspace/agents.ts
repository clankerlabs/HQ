// The agents of a workspace: every one that sends heartbeats, with its state of each repository, its card, its own log and
// what it ran.
import { isObject } from "@clankerlabs/common/core/values";
import { plainText } from "../shared/text.ts";
import { json, Refused } from "../shared/http.ts";
import { at, type JsonObject, list, parseJson } from "../shared/json.ts";
import { WORKSPACE_NAME } from "../shared/names.ts";
import { rows } from "../shared/sql.ts";
import { type Activity, activityOf, count } from "./activity.ts";
import { AgentLogin } from "./agent-login.ts";
import { type Card, cardOf, type CardSummary, cardSummary } from "./card.ts";
import { type Actor, ownedAgent, type WorkspaceHost } from "./host.ts";
import { type AgentRepoRow, DAY, overview, type RunRow } from "./overview.ts";

/** The most an agent's `info` may be (JSON characters), in one heartbeat and once merged into what is kept: it is sent to every sidebar. */
const INFO_MAX_CHARACTERS = 16 * 1024;
/** Rows of its log kept for each agent, and lines taken from one heartbeat. */
const LOG_KEPT = 500;
const LOG_PER_HEARTBEAT = 50;
const LOG_LINE_MAX = 500;
/** The overview reaches back 30 days, plus a margin for the reader's time zone. */
const RUNS_KEPT_MS = 35 * DAY;
const POD_TEXT_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const MAX_POD_MEMBERS = 16;

type AgentRow = {
  id: string;
  info: string;
  joined_at: number;
  last_seen: number;
  offline_announced: number;
};

/** What an agent has of one repository. */
interface RepoState {
  readonly head: string | null;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly status: string;
  readonly detail: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly updated_at: number;
}
export interface Agent {
  readonly id: string;
  readonly info: JsonObject;
  readonly joined_at: number;
  readonly last_seen: number;
  readonly online: boolean;
  readonly card: CardSummary | null;
  readonly repos: Readonly<Record<string, RepoState>>;
}

const infoOf = (stored: string): JsonObject => {
  const info = parseJson(stored);
  return isObject(info) ? info : {};
};
const stateOf = ({
  head,
  branch,
  dirty,
  status,
  detail,
  ahead,
  behind,
  updated_at,
}: AgentRepoRow): RepoState => ({
  head,
  branch,
  dirty: !!dirty,
  status,
  detail,
  ahead,
  behind,
  updated_at,
});
const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** What an agent in a pod reports of it: the public name, the dev container it shows and the ones it can. Anything else is dropped. */
function podOf(value: unknown): JsonObject | null {
  if (!isObject(value)) return null;
  const text = (v: unknown): string =>
    typeof v === "string" && POD_TEXT_RE.test(v) ? v : "";
  const members = list(value.members)
    .slice(0, MAX_POD_MEMBERS)
    .map((member) => ({
      slug: text(at(member, "slug")),
      name: text(at(member, "name")),
    }))
    .filter((member) => member.slug && member.name);
  return {
    project: text(value.project),
    hostname: text(value.hostname),
    selected: text(value.selected),
    members,
  };
}

/** What an agent's pod can try of the reviews, and what it is trying: who may open the dev address reads it on the review. */
function trialOf(value: unknown): JsonObject | null {
  if (!isObject(value)) return null;
  const text = (v: unknown): string =>
    typeof v === "string" && POD_TEXT_RE.test(v) ? v : "";
  const now = value.now;
  return {
    repos: list(value.repos)
      .slice(0, MAX_POD_MEMBERS)
      .map(text)
      .filter(Boolean),
    hostname: text(value.hostname),
    now: isObject(now)
      ? {
          review: text(now.review),
          repo: text(now.repo),
          head: text(now.head),
          state: text(now.state),
          step: text(now.step),
        }
      : null,
  };
}

export class Agents {
  readonly #host: WorkspaceHost;
  readonly #login: AgentLogin;
  readonly #offlineMs: number;
  readonly #forgetMs: number;

  constructor(
    host: WorkspaceHost,
    { offlineMs, forgetMs }: { offlineMs: number; forgetMs: number },
  ) {
    this.#host = host;
    this.#login = new AgentLogin(host);
    this.#offlineMs = offlineMs;
    this.#forgetMs = forgetMs;
  }

  async route(
    method: string,
    path: readonly string[],
    body: JsonObject,
    url: URL,
    actor: (claimed?: string | null) => Actor,
  ): Promise<Response> {
    const [id, part, ask] = path;
    if (id === undefined) {
      if (method === "GET") return json(this.list());
      throw notHere();
    }
    const asked = () => actor(url.searchParams.get("as"));
    switch (
      `${method} ${[part, ...path.slice(2).map(() => ":id")].filter(Boolean).join("/")}`.trim()
    ) {
      case "DELETE":
        return this.#remove(id, actor());
      case "POST heartbeat":
        return json(this.heartbeat(actor(id).id, body));
      case "GET card":
        return this.#readCard(id);
      case "PUT card":
        return this.#putCard(id, body, asked());
      case "GET log":
        return this.#readLog(id, url.searchParams, asked());
      case "POST activity":
        return this.#addActivity(id, body, asked());
      case "POST login":
        return this.#login.submit(id, body, asked());
      case "GET login/:id":
        return this.#login.read(id, ask ?? "", asked());
      case "DELETE login/:id":
        return this.#login.consume(id, ask ?? "", asked());
      default:
        throw notHere();
    }
  }

  list(): Agent[] {
    const { sql } = this.#host;
    const now = Date.now();
    const cards = new Map(
      rows<{ agent: string; card: string }>(
        sql,
        "SELECT agent, card FROM agent_cards",
      ).map((c) => [c.agent, cardSummary(parseJson(c.card) as Card)]),
    );
    const repos = Map.groupBy(
      rows<AgentRepoRow>(sql, "SELECT * FROM agent_repos ORDER BY repo"),
      (repo) => repo.agent,
    );
    return rows<AgentRow>(sql, "SELECT * FROM agents ORDER BY id").map(
      ({ id, info, joined_at, last_seen }) => ({
        id,
        info: infoOf(info),
        joined_at,
        last_seen,
        online: now - last_seen < this.#offlineMs,
        card: cards.get(id) ?? null,
        repos: Object.fromEntries(
          (repos.get(id) ?? []).map((repo) => [repo.repo, stateOf(repo)]),
        ),
      }),
    );
  }

  /** Who else is here: the agents online, but for the one that asks. */
  peers(self: string, repo: string | null): Response {
    const now = Date.now();
    const peers = this.list()
      .filter((a) => a.online && a.id !== self && (!repo || a.repos[repo]))
      .map((agent) => ({
        agent: agent.id,
        live: true,
        idle_seconds: Math.round((now - agent.last_seen) / 1000),
        task: agent.info.task ?? null,
        host: agent.info.host ?? null,
        repos: Object.fromEntries(
          Object.entries(agent.repos).map(([name, { status, head, dirty }]) => [
            name,
            { status, head, dirty },
          ]),
        ),
      }));
    return json({ peers, count: peers.length });
  }

  heartbeat(
    id: string,
    body: JsonObject,
  ): { ok: true; seq: number; now: number } {
    if (!WORKSPACE_NAME.test(id))
      throw new Refused(400, "bad_name", "invalid agent id");
    const { log, sql } = this.#host;
    const now = Date.now();
    const info: JsonObject = isObject(body.info) ? { ...body.info } : {};
    if ("pod" in info) info.pod = podOf(info.pod);
    if ("trial" in info) info.trial = trialOf(info.trial);
    const [existing] = rows<AgentRow>(
      sql,
      "SELECT * FROM agents WHERE id = ?",
      id,
    );
    const before = existing ? infoOf(existing.info) : {};
    const merged = JSON.stringify({ ...before, ...info });
    if (merged.length > INFO_MAX_CHARACTERS)
      throw new Refused(
        413,
        "too_large",
        `an agent's info is at most ${INFO_MAX_CHARACTERS} characters`,
      );
    if (existing) {
      rows(
        sql,
        "UPDATE agents SET last_seen = ?, info = ?, offline_announced = 0 WHERE id = ?",
        now,
        merged,
        id,
      );
      if (now - existing.last_seen >= this.#offlineMs)
        log.emit("agent.online", { agent: id });
      // Whether its coding agent is signed in, and which dev container its pod's public name shows, are in every sidebar.
      if (info.auth !== undefined && info.auth !== before.auth)
        log.emit("agent.updated", { agent: id, auth: info.auth });
      // The models it offers are in every message box.
      if (
        info.models !== undefined &&
        JSON.stringify(info.models) !== JSON.stringify(before.models ?? null)
      )
        log.emit("agent.updated", { agent: id, models: true });
      if (
        info.pod !== undefined &&
        (at(info.pod, "selected") ?? null) !==
          (at(before.pod, "selected") ?? null)
      )
        log.emit("agent.updated", { agent: id, pod: info.pod });
      if (
        info.trial !== undefined &&
        JSON.stringify(info.trial) !== JSON.stringify(before.trial ?? null)
      )
        log.emit("agent.updated", { agent: id, trial: true });
    } else {
      rows(
        sql,
        "INSERT INTO agents (id, info, joined_at, last_seen) VALUES (?, ?, ?, ?)",
        id,
        merged,
        now,
        now,
      );
      log.emit("agent.joined", { agent: id, info });
    }
    this.#appendLog(id, list(body.log), now);
    this.#setRepos(id, isObject(body.repos) ? body.repos : {}, now);
    return { ok: true, seq: log.latest(), now };
  }

  #setRepos(agent: string, reported: JsonObject, now: number): void {
    const { log, sql } = this.#host;
    const changes: ({ repo: string } & Omit<RepoState, "updated_at">)[] = [];
    for (const [repo, value] of Object.entries(reported)) {
      if (!WORKSPACE_NAME.test(repo) || !isObject(value)) continue;
      const [previous] = rows<AgentRepoRow>(
        sql,
        "SELECT * FROM agent_repos WHERE agent = ? AND repo = ?",
        agent,
        repo,
      );
      const state = {
        head: textOrNull(value.head),
        branch: textOrNull(value.branch),
        dirty: !!value.dirty,
        status: textOrNull(value.status) ?? "unknown",
        detail: textOrNull(value.detail)?.slice(0, 500) ?? null,
        ahead: count(value.ahead),
        behind: count(value.behind),
      };
      rows(
        sql,
        "INSERT OR REPLACE INTO agent_repos (agent, repo, head, branch, dirty, status, detail, ahead, behind, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        agent,
        repo,
        state.head,
        state.branch,
        state.dirty ? 1 : 0,
        state.status,
        state.detail,
        state.ahead,
        state.behind,
        now,
      );
      if (
        previous?.head !== state.head ||
        !!previous.dirty !== state.dirty ||
        previous.status !== state.status
      )
        changes.push({ repo, ...state });
    }
    if (changes.length) log.emit("agent.state", { agent, repos: changes });
  }

  /** A person removes themselves and their own agents. */
  #remove(id: string, { id: actor, login }: Actor): Response {
    if (login !== null && id !== login && !id.startsWith(`${login}.`))
      throw new Refused(403, "not_you", `${actor} cannot remove ${id}`);
    if (!this.#drop(id)) throw new Refused(404, "not_found", "no such agent");
    this.#host.log.emit("agent.left", { agent: id });
    return json({ ok: true });
  }

  /** Forgets everything the workspace holds of an agent. False when there is none. */
  #drop(id: string): boolean {
    const { sql } = this.#host;
    for (const table of ["agent_repos", "agent_cards", "agent_logs"])
      rows(sql, `DELETE FROM ${table} WHERE agent = ?`, id);
    return (
      rows(sql, "DELETE FROM agents WHERE id = ? RETURNING id", id).length > 0
    );
  }

  /** Says who went offline, once each, and forgets who has been gone for long. True while there is anyone left to watch. */
  sweep(): boolean {
    const { log, sql } = this.#host;
    const now = Date.now();
    rows(sql, "DELETE FROM run_stats WHERE at < ?", now - RUNS_KEPT_MS);
    for (const { id, last_seen } of rows<AgentRow>(
      sql,
      "UPDATE agents SET offline_announced = 1 WHERE last_seen < ? AND offline_announced = 0 RETURNING *",
      now - this.#offlineMs,
    )) {
      log.emit("agent.offline", { agent: id, last_seen });
    }
    for (const { id } of rows<AgentRow>(
      sql,
      "SELECT * FROM agents WHERE last_seen < ?",
      now - this.#forgetMs,
    )) {
      this.#drop(id);
      log.emit("agent.left", { agent: id, reason: "forgotten" });
    }
    return rows(sql, "SELECT 1 AS found FROM agents LIMIT 1").length > 0;
  }

  // ---- its log ---------------------------------------------------------------------------

  // No event says that a line came: it is no news for the workspace, and its owner's screen asks for it while it is open.
  #appendLog(agent: string, lines: readonly unknown[], now: number): void {
    const { sql } = this.#host;
    for (const entry of lines.slice(-LOG_PER_HEARTBEAT)) {
      const line = typeof entry === "string" ? entry : at(entry, "line");
      const written = at(entry, "at");
      if (typeof line !== "string" || !line) continue;
      const cleaned = plainText(line).slice(0, LOG_LINE_MAX);
      rows(
        sql,
        "INSERT INTO agent_logs (agent, at, line) VALUES (?, ?, ?)",
        agent,
        typeof written === "number" && written <= now + 60_000 ? written : now,
        cleaned,
      );
    }
    rows(
      sql,
      "DELETE FROM agent_logs WHERE agent = ?1 AND id <= (SELECT id FROM agent_logs WHERE agent = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)",
      agent,
      LOG_KEPT,
    );
  }

  /** For the agent and the person it belongs to, nobody else: a log can say what a person's agent does in their repositories. */
  #readLog(id: string, query: URLSearchParams, actor: Actor): Response {
    ownedAgent(id, actor, "the log");
    const after = Number(query.get("after")) || 0;
    const limit = Math.min(
      Math.max(Number(query.get("limit")) || 200, 1),
      LOG_KEPT,
    );
    const lines = rows<{ id: number; at: number; line: string }>(
      this.#host.sql,
      "SELECT id, at, line FROM agent_logs WHERE agent = ? AND id > ? ORDER BY id DESC LIMIT ?",
      id,
      after,
      limit,
    );
    return json({ agent: id, lines: lines.reverse() });
  }

  // ---- its card --------------------------------------------------------------------------

  #storedCard(id: string): string | null {
    return (
      rows<{ card: string }>(
        this.#host.sql,
        "SELECT card FROM agent_cards WHERE agent = ?",
        id,
      )[0]?.card ?? null
    );
  }

  #readCard(id: string): Response {
    const stored = this.#storedCard(id);
    if (stored === null)
      throw new Refused(404, "not_found", `${id} has published no card`);
    // One kept before capabilities were dropped may still hold a claim: it is not served, whatever the row says.
    return json({ ...(parseJson(stored) as Card), capabilities: {} });
  }

  #putCard(id: string, body: JsonObject, actor: Actor): Response {
    if (!WORKSPACE_NAME.test(id))
      throw new Refused(400, "bad_name", "invalid agent id");
    ownedAgent(id, actor, "the card");
    const card = cardOf(body);
    const stored = JSON.stringify(card);
    if (this.#storedCard(id) !== stored) {
      rows(
        this.#host.sql,
        "INSERT OR REPLACE INTO agent_cards (agent, card, updated_at) VALUES (?, ?, ?)",
        id,
        stored,
        Date.now(),
      );
      this.#host.log.emit("agent.updated", {
        agent: id,
        card: cardSummary(card),
      });
    }
    return json(card);
  }

  // ---- what it does ------------------------------------------------------------------------

  #addActivity(id: string, body: JsonObject, actor: Actor): Response {
    if (!WORKSPACE_NAME.test(id))
      throw new Refused(400, "bad_name", "invalid agent id");
    ownedAgent(id, actor, "the activity");
    const activity = activityOf(body);
    this.#host.log.emit("agent.activity", { agent: id, ...activity });
    if (activity.kind === "run.finished") this.#recordRun(id, activity);
    return json({ ok: true }, 201);
  }

  /** A run reported twice (the same agent and run) is one row. */
  #recordRun(agent: string, activity: Activity): void {
    rows(
      this.#host.sql,
      `INSERT OR REPLACE INTO run_stats (run, agent, at, state, where_, conversation, duration_ms, files, added, removed, tokens_in, tokens_out, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      activity.run,
      agent,
      Date.now(),
      activity.state,
      activity.where,
      activity.conversation,
      activity.duration_ms,
      activity.files.length,
      activity.added,
      activity.removed,
      activity.tokens?.input ?? null,
      activity.tokens?.output ?? null,
      activity.error,
    );
  }

  /** The workspace's numbers over the last days. `tz` is the reader's UTC offset in minutes, so that a day is theirs. */
  overview(query: URLSearchParams): Response {
    const { log, sql } = this.#host;
    const now = Date.now();
    const days = Number(query.get("days")) || 7;
    const tz = Math.max(
      -840,
      Math.min(840, Math.round(Number(query.get("tz")) || 0)),
    );
    // Only the window (plus a day for the reader's time zone), never the whole history.
    const since = now - (Math.max(1, Math.min(30, days)) + 1) * DAY;
    return json(
      overview({
        runs: rows<RunRow>(sql, "SELECT * FROM run_stats WHERE at >= ?", since),
        commits: log.headMoves(since),
        repos: rows<AgentRepoRow>(sql, "SELECT * FROM agent_repos"),
        now,
        days,
        tz,
      }),
    );
  }
}

const notHere = (): Refused =>
  new Refused(404, "not_found", "no such route of an agent");
