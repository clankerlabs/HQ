// Release checks: what the team's projects are built on is looked at once a day, and a release worth taking becomes a
// task on the workspace's board. The looking is an app at the tools server like every other one (lib/release-check/): a
// manager adds it from the catalog, connects its GitHub account, and turns its schedule on, all where that is done for
// any app. This file is its entry in the catalog, how it is made when somebody adds it (`addReleaseChecks`), and what
// decides about everything it says.
//
// WHAT THE APP MAY DO is what this file answers at one secret address, `POST /hooks/:id/:secret`, the same way in as an
// incoming hook's (src/hooks.js: the MAC, the hash, one 404 for everything that is wrong):
//
//   {}                        {projects}: the team's repositories
//   {suggestion: {...}}       {task, why?}: it is judged by the rules below. A task, a comment on one, or nothing
//
// It reads nothing of the board and writes only in the one channel, as a profile of the manager who added it. Once the app is
// removed nobody holds the address any more, and adding it again makes a new one.
//
// THE RULES, applied to the board's own tasks and to nothing kept beside them:
//   - one version of one thing is suggested once, ever: its task's id is made of the two;
//   - one open task for each thing: a newer version is a comment on it;
//   - at most MAX_OPEN open at once, except a security fix, which never waits;
//   - once suggested, and its task finished or declined, a thing stays quiet until QUIET_MS after the suggestion, except
//     for a security fix.
//
// WHAT A RELEASE SAYS is other people's words. It is cut to a few lines, mentions nobody (so it sets no agent off) and
// is quoted, so that an agent asked to do the task reads it as what somebody else wrote.

import { sha256 } from "./auth.js";
import { clean, isObject } from "./fields.js";
import { gateRepos } from "./github-app.js";
import { hookError, hookNotFound, mintHookSecret, randomHex, sameHash } from "./hooks.js";
import { CHANGE, READ, Upstream, ask, audit, idOf, json, need, seg } from "./integration-call.js";

const MAX_OPEN = 3;
const QUIET_MS = 30 * 24 * 60 * 60_000;
const PROJECTS_MAX = 20;
/** One check is a few calls and one for each suggestion; this leaves room for two in a minute. */
const RATE_MAX = 90;
const RATE_WINDOW_MS = 60_000;
const PROFILE = "hook-release-checks";
/** The account of the app's that is this server's own key (lib/release-check/index.ts): filled in here, and nobody's to connect. */
const OWN_KEY = "hq";
export const isOwnKey = (requirement, def) => requirement === OWN_KEY && def?.scope === "app" && def.definition?.name === "HQ";
export const isReleaseChecks = (app) => isOwnKey(OWN_KEY, app.requirements?.accounts?.[OWN_KEY]);
const CHANNEL = "releases";
const WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_RE = /^(npm|image):(?=.{1,214}$)@?[A-Za-z0-9][\w.-]*(?:\/[\w.-]+)*$/;
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const DUMMY_HASH = "0".repeat(64);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS release_checks (
  slot        INTEGER PRIMARY KEY CHECK (slot = 1),
  id          TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  integration TEXT NOT NULL,
  app         TEXT NOT NULL,
  channel     TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  win_start   INTEGER NOT NULL DEFAULT 0,
  win_count   INTEGER NOT NULL DEFAULT 0
);
`;

const nameOf = (key) => key.slice(key.indexOf(":") + 1);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
/** Somebody else's words, on one line: no markup that hides or links, and nobody is mentioned. */
const quoted = (v, max) => clean(v, max).replace(/@/g, "@\u200b").replace(/[<>[\]`|]/g, "").trim();
const projectsIn = (v) => list(v, 10).flatMap((p) => (typeof p === "string" && /^[\w.-]{1,100}$/.test(p) ? [p] : []));
const and = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** A suggestion as it is used, or null when the app sent something else. */
export function suggestionOf(s) {
  if (!isObject(s) || !KEY_RE.test(s.key ?? "") || !VERSION_RE.test(s.from ?? "") || !VERSION_RE.test(s.to ?? "") || s.from === s.to) return null;
  const url = typeof s.url === "string" && s.url.length <= 300 && /^https:\/\/github\.com\/[\w./@%+-]+$/.test(s.url) ? s.url : "";
  return {
    key: s.key,
    names: [s.key, ...list(s.also, 10).filter((k) => KEY_RE.test(k))].map(nameOf),
    from: s.from,
    to: s.to,
    url,
    projects: projectsIn(s.projects),
    adds: list(s.adds, 6).map((l) => quoted(l, 200)).filter(Boolean),
    security: list(s.security, 5).flatMap((p) => (isObject(p) && ["critical", "high"].includes(p.severity) ? [{ severity: p.severity, summary: quoted(p.summary, 160) }] : [])),
  };
}

/** What the task says. Its first line is its title wherever tasks are listed. */
export function textOf(s) {
  const n = s.security.length;
  return [
    `${n ? "Security: upgrade" : "Upgrade"} ${and(s.names)} from ${s.from} to ${s.to}`,
    // The worst five are told, so of five it is not known that they are all.
    ...(n ? [`${n === 1 ? "It fixes a security problem" : `It fixes ${n < 5 ? n : "several"} security problems`} in the version in use:`, s.security.map((p) => `> - ${p.summary} (${p.severity})`).join("\n")] : []),
    ...(s.adds.length ? ["What its makers say is new:", s.adds.map((l) => `> - ${l}`).join("\n")] : []),
    [...(s.projects.length ? [`Used in ${and(s.projects)}.`] : []), ...(s.url ? [`[Release notes](${s.url})`] : [])].join(" "),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---- in the workspace's object ------------------------------------------------------------------------

export class ReleaseChecks {
  constructor(ws) {
    this.ws = ws;
  }
  init() {
    this.ws.sql.exec(SCHEMA);
  }
  row() {
    return this.ws.one("SELECT * FROM release_checks WHERE slot = 1");
  }
  /** Is `id` the address of this workspace's checks? */
  owns(id) {
    return this.row()?.id === id;
  }

  /** What `addReleaseChecks` keeps here. Only this server's own Worker reaches it. */
  async internal({ op, ...a }) {
    const app = this.row()?.app ?? null;
    if (op !== "put") return json({ app });
    // Made while somebody else was making it too: the first one stands.
    if (app !== a.was) return json({ put: false });
    this.ws.q("INSERT OR REPLACE INTO release_checks (slot, id, secret_hash, integration, app, channel, created_by) VALUES (1, ?, ?, ?, ?, ?, ?)", a.id, a.hash, a.integration, a.app, CHANNEL, a.by);
    return json({ put: true });
  }

  /** One call of the app's: its address was already found to be one this server made. */
  async ingest(request) {
    const row = this.row();
    const right = sameHash(row?.secret_hash ?? DUMMY_HASH, request.headers.get("x-gateway-hook-hash") ?? "");
    const board = row && this.ws.hooks.boardAs(request.headers.get("x-gateway-workspace") ?? "", row.created_by, PROFILE);
    if (!right || !board || !(await this.ws.hooks.makerAdmitted(row.created_by))) return hookNotFound();
    let b;
    try {
      b = await request.json();
    } catch {
      return hookError(400, "bad_json", "body must be JSON");
    }
    if (!isObject(b)) return hookError(400, "bad_request", "body is an object");
    const now = this.ws.now();
    const over = `? - win_start >= ${RATE_WINDOW_MS}`;
    const slot = this.ws.q(`UPDATE release_checks SET win_start = CASE WHEN ${over} THEN ? ELSE win_start END, win_count = CASE WHEN ${over} THEN 1 ELSE win_count + 1 END WHERE ${over} OR win_count < ? RETURNING id`, now, now, now, now, RATE_MAX);
    if (!slot.length) return hookError(429, "slow_down", `at most ${RATE_MAX} calls a minute`, { "retry-after": "60" });

    if (b.suggestion !== undefined) {
      const s = suggestionOf(b.suggestion);
      return s ? this.judge(board, row.channel, s, now) : hookError(400, "bad_suggestion", "that is not a suggestion");
    }
    return json({ projects: gateRepos(this.ws.env).slice(0, PROJECTS_MAX) });
  }

  /** The rules of the top of this file. */
  async judge(board, channel, s, now) {
    const tasks = async (state, label) => {
      const r = await board("GET", `/tasks?${new URLSearchParams({ channel, state, label, limit: "100" })}`);
      if (!r.ok) throw new Error(`the board answered ${r.status}`);
      return (await r.json()).tasks.map((t) => t.message);
    };
    const nothing = (why) => json({ task: null, why });
    const urgent = s.security.length > 0;
    const of = await tasks("all", `release=${s.key}`);
    const open = of.find((m) => !["completed", "failed", "canceled"].includes(m.task.state));
    const id = `release-${(await sha256(`${s.key}@${s.to}`)).slice(0, 32)}`;
    if (of.some((m) => m.labels?.version === s.to)) return nothing("said");
    if (open) {
      const said = await board("POST", "/messages", { re: open.id, text: textOf(s), id });
      if (!said.ok) return hookError(502, "board_failed", "the board did not take the message");
      return json({ task: open.id, why: "newer" });
    }
    if (!urgent) {
      if (of.some((m) => now - Date.parse(m.createdAt) < QUIET_MS)) return nothing("quiet");
      if ((await tasks("open", "suggestion=release")).length >= MAX_OPEN) return nothing("enough");
    }
    const made = await board("POST", "/tasks", { channel, id, text: textOf(s), labels: { suggestion: "release", release: s.key, version: s.to, ...(urgent ? { security: "yes" } : {}) } });
    if (!made.ok) return hookError(502, "board_failed", "the board did not take the task");
    return json({ task: (await made.json()).task?.id ?? null });
  }
}

// ---- adding it ------------------------------------------------------------------------------------------

/** Its entry in the catalog of an integration managed from here; null where this server could not make it work. */
export const releaseChecksEntry = (env) =>
  env.GATEWAY_BROKER_SECRET && gateRepos(env).length ? { id: "release-checks", name: "Release checks", description: "Makes a task when something your projects use has a release worth taking.", way: "sign-in" } : null;

/** What the app is made of: its files, with the one host it may write to and the time of day it runs at. */
function filesFor(files, origin) {
  const [a, b] = crypto.getRandomValues(new Uint8Array(2));
  const values = { HQ_HOST: new URL(origin).host, CRON: `${a % 60} ${4 + (b % 4)} * * *` };
  return Object.entries(files).map(([path, content]) => ({ path, content: content.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => values[k]) }));
}

/**
 * Makes the app at the integration, with its key, as `conn.person`: the id it has there. `workspace` is whose board gets
 * the tasks. `team` is what the Worker brings: the app's `files`, this server's `origin`, `board(workspace)` as the
 * person (null: no board), and `kept(workspace, op)`, the object above.
 */
export async function addReleaseChecks(conn, org, workspace, team) {
  const { login } = conn.person;
  if (!org.canManage) throw new Upstream(403, "manager_only", "a manager adds the release checks");
  const board = typeof workspace === "string" && WORKSPACE_RE.test(workspace) ? team.board(workspace) : null;
  const seen = await board?.("GET", `/grants/explain?channel=${CHANNEL}`);
  const may = seen?.ok ? await seen.json().catch(() => null) : null;
  if (!may?.can?.includes?.("post")) throw new Upstream(403, "not_allowed", `the tasks go to #${CHANNEL} on the board of \`workspace\`, and you may not post there`);

  const { app: was } = await team.kept(workspace, { op: "get" });
  if (was) {
    const there = await ask(conn, "GET", `${org.at}/apps/${seg(was)}`, READ).catch((e) => {
      if (e instanceof Upstream && e.code === "not_found") return null;
      throw e;
    });
    if (there) throw new Upstream(409, "already_on", "this team has the release checks already");
  }

  const id = `${workspace}~h${randomHex(8)}`;
  const secret = await mintHookSecret(conn.env, id);
  const files = filesFor(team.files, team.origin);
  const app = need(conn, idOf((await ask(conn, "POST", `${org.at}/apps`, CHANGE, { body: { name: releaseChecksEntry(conn.env).name, files } })).id));
  const at = `${org.at}/apps/${seg(app)}`;
  try {
    await ask(conn, "POST", `${at}/deploy`, CHANGE, { body: { files } });
    const key = await ask(conn, "POST", `${at}/accounts/app/${OWN_KEY}/connections`, CHANGE, { body: {} });
    await ask(conn, "POST", `${org.at}/connections/${seg(need(conn, idOf(key.id)))}/submit`, CHANGE, { body: { method: "key", fields: { address: `${team.origin}/hooks/${id}`, key: secret } } });
    if (!(await team.kept(workspace, { op: "put", was, id, hash: await sha256(secret), integration: conn.server.name, app, by: login })).put) throw new Upstream(409, "already_on", "this team has the release checks already");
  } catch (e) {
    // Half of it is worse than none: the app goes again, and the reason is said.
    await ask(conn, "DELETE", at, CHANGE).catch(() => null);
    throw e;
  }
  audit(conn.server.name, login, "release_checks_added", { app });
  return app;
}
