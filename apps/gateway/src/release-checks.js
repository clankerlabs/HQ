// Release checks: what the team's projects are built on is looked at once a day, and a release worth taking becomes a
// task on the workspace's board. The looking is an app at the tools server (lib/release-check/), which HQ puts there
// when a manager turns the checks on; this file is what turns it on, and what decides about everything it says.
//
//   GET    /w/:ws/integrations/:name/release-checks          ReleaseChecks
//   POST   /w/:ws/integrations/:name/release-checks          {channel}: 201 ReleaseChecks. A manager's
//   PATCH  /w/:ws/integrations/:name/release-checks          {channel?, follow?: [key]}: ReleaseChecks. A manager's
//   POST   /w/:ws/integrations/:name/release-checks/run      looks now, and every day from then on: ReleaseChecks. A
//                                                            manager's, once GitHub is connected
//   DELETE /w/:ws/integrations/:name/release-checks          204. A manager's
//
// ReleaseChecks  {on: false, canManage, projects} or {on: true, canManage, app, channel, by, stopped, connected,
//                started, running, checkedAt, problems, found: [{key, version, projects, on}]}
//
// WHAT THE APP MAY DO is what this file answers at one secret address, `POST /hooks/:id/:secret`, the same way in as an
// incoming hook's (src/hooks.js: the MAC, the hash, one 404 for everything that is wrong):
//
//   {}                        {projects}: the team's repositories
//   {found: [...]}            {follow}: which of them to look for releases of
//   {suggestion: {...}}       {task, why?}: it is judged by the rules below. A task, a comment on one, or nothing
//   {done: true, problems}    the check is over
//
// It reads nothing of the board and writes only in the one channel, as a profile of the manager who turned it on.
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
import { CHANGE, Upstream, ask, audit, fail, idOf, json, need, noContent, seg } from "./integration-call.js";

const MAX_OPEN = 3;
const QUIET_MS = 30 * 24 * 60 * 60_000;
const FOLLOW_FIRST = 12;
const FOLLOW_MAX = 30;
const FOUND_MAX = 60;
const PROJECTS_MAX = 20;
/** One check is a few calls and one for each suggestion; this leaves room for two in a minute. */
const RATE_MAX = 90;
const RATE_WINDOW_MS = 60_000;
/** A check that has not ended by then will not. */
const RUNNING_MS = 15 * 60_000;
const PROFILE = "hook-release-checks";
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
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
  follow      TEXT,
  found       TEXT NOT NULL DEFAULT '[]',
  problems    TEXT NOT NULL DEFAULT '[]',
  started_at  INTEGER,
  checked_at  INTEGER,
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

/** Which of what was found is followed: what the team chose, or the first ones until it does. */
const followed = (row, found) => {
  const chosen = row.follow === null ? null : JSON.parse(row.follow);
  return found.filter((f, i) => (chosen ? chosen.includes(f.key) : i < FOLLOW_FIRST)).map((f) => f.key);
};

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

  /** What the routes below keep here. Only this server's own Worker reaches it. */
  async internal({ op, ...a }) {
    if (op === "make") {
      const made = this.ws.q("INSERT INTO release_checks (slot, id, secret_hash, integration, app, channel, created_by) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id", a.id, a.hash, a.integration, a.app, a.channel, a.by);
      return json({ made: made.length === 1 });
    }
    if (op === "drop") this.ws.q("DELETE FROM release_checks WHERE app = ?", a.app);
    if (op === "started") this.ws.q("UPDATE release_checks SET started_at = ?, problems = '[]'", this.ws.now());
    if (op === "set") {
      if (a.channel) this.ws.q("UPDATE release_checks SET channel = ?", a.channel);
      if (a.follow) this.ws.q("UPDATE release_checks SET follow = ?", JSON.stringify(a.follow));
    }
    const row = this.row();
    if (!row) return json({ row: null });
    const found = JSON.parse(row.found);
    const on = followed(row, found);
    const running = row.started_at !== null && row.started_at > (row.checked_at ?? 0) && this.ws.now() - row.started_at < RUNNING_MS;
    return json({
      row: {
        integration: row.integration,
        app: row.app,
        channel: row.channel,
        by: row.created_by,
        stopped: !(await this.ws.hooks.makerAdmitted(row.created_by)),
        started: row.started_at !== null,
        running,
        checkedAt: row.checked_at,
        problems: JSON.parse(row.problems),
        found: found.map((f) => ({ ...f, on: on.includes(f.key) })),
      },
    });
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

    if (b.found !== undefined) {
      const found = list(b.found, FOUND_MAX).flatMap((f) => (isObject(f) && KEY_RE.test(f.key ?? "") && VERSION_RE.test(f.version ?? "") ? [{ key: f.key, version: f.version, projects: projectsIn(f.projects) }] : []));
      this.ws.q("UPDATE release_checks SET found = ?", JSON.stringify(found));
      return json({ follow: followed(row, found) });
    }
    if (b.suggestion !== undefined) {
      const s = suggestionOf(b.suggestion);
      return s ? this.judge(board, row.channel, s, now) : hookError(400, "bad_suggestion", "that is not a suggestion");
    }
    if (b.done === true) {
      this.ws.q("UPDATE release_checks SET checked_at = ?, problems = ?", now, JSON.stringify(list(b.problems, 5).map((p) => clean(p, 200)).filter(Boolean)));
      return json({});
    }
    this.ws.q("UPDATE release_checks SET started_at = ?, problems = '[]'", now);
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

// ---- the routes -------------------------------------------------------------------------------------------

/** What the app is made of: its files, with the one host it may write to and the time of day it runs at. */
function filesFor(files, origin) {
  const [a, b] = crypto.getRandomValues(new Uint8Array(2));
  const values = { HQ_HOST: new URL(origin).host, CRON: `${a % 60} ${4 + (b % 4)} * * *` };
  return Object.entries(files).map(([path, content]) => ({ path, content: content.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => values[k]) }));
}

/**
 * One request of a signed-in person's. `conn` and `org` are theirs at the integration; `boardAs(login)` is the
 * workspace's board as somebody; `kept(op, more)` is the object above; `accountOf(app)` whether GitHub is connected.
 */
export async function releaseCheckRoute({ env, method, rest, body, conn, org, ws, files, origin, boardAs, kept, accountOf }) {
  const { login } = conn.person;
  const projects = gateRepos(env).slice(0, PROJECTS_MAX);
  const state = async (row) => {
    if (!row) return { on: false, canManage: org.canManage, projects };
    const { integration, ...said } = row;
    // Only whoever turned it on is sure to see the app there.
    const account = await accountOf(row.app);
    return { on: true, canManage: org.canManage, ...said, connected: account?.connected ?? (row.by === login ? false : row.checkedAt !== null) };
  };
  const { row } = await kept("get");
  if (method === "GET" && rest === "") return json(await state(row));
  if (!["", "/run"].includes(rest)) return fail(404, "not_found", "not found");
  if (!org.canManage) throw new Upstream(403, "manager_only", "a manager turns the release checks on, changes them and turns them off");

  const mayPost = async (channel, who) => {
    if (typeof channel !== "string" || channel.length > 200 || !CHANNEL_RE.test(channel)) throw new Upstream(400, "bad_channel", "`channel` is a channel of the board");
    for (const person of new Set([login, who])) {
      const seen = await boardAs(person)?.("GET", `/grants/explain?channel=${seg(channel)}`);
      const may = seen?.ok ? await seen.json().catch(() => null) : null;
      if (!may?.can?.includes?.("post")) throw new Upstream(403, "not_allowed", "no such channel for you");
    }
  };

  if (method === "POST" && rest === "") {
    if (row) return fail(409, "already_on", "the release checks are on already");
    if (!projects.length) return fail(409, "no_projects", "this server knows no repositories of the team's to look at");
    if (!env.GATEWAY_BROKER_SECRET) return fail(501, "no_key", "this gateway holds no broker secret (GATEWAY_BROKER_SECRET), so it cannot sign the address the tasks come to");
    await mayPost(body.channel, login);
    const id = `${ws}~h${randomHex(8)}`;
    const secret = await mintHookSecret(env, id);
    const app = need(conn, idOf((await ask(conn, "POST", `${org.at}/apps`, CHANGE, { body: { name: "Release checks", files: filesFor(files, origin) } })).id));
    const at = `${org.at}/apps/${seg(app)}`;
    try {
      await ask(conn, "POST", `${at}/deploy`, CHANGE, { body: { files: filesFor(files, origin) } });
      const key = await ask(conn, "POST", `${at}/accounts/app/hq/connections`, CHANGE, { body: {} });
      await ask(conn, "POST", `${org.at}/connections/${seg(need(conn, idOf(key.id)))}/submit`, CHANGE, { body: { method: "key", fields: { address: `${origin}/hooks/${id}`, key: secret } } });
      if (!(await kept("make", { id, hash: await sha256(secret), integration: conn.server.name, app, channel: body.channel, by: login })).made) throw new Upstream(409, "already_on", "the release checks are on already");
    } catch (e) {
      // Half of it is worse than none: the app goes again, and the reason is said.
      await ask(conn, "DELETE", at, CHANGE).catch(() => null);
      throw e;
    }
    audit(conn.server.name, login, "release_checks_on", { app });
    return json(await state((await kept("get")).row), 201);
  }

  if (!row) return fail(409, "off", "the release checks are off");
  if (method === "PATCH" && rest === "") {
    const follow = body.follow === undefined ? undefined : list(body.follow, FOLLOW_MAX + 1);
    if (follow && (follow.length > FOLLOW_MAX || !follow.every((k) => KEY_RE.test(k)))) return fail(400, "invalid_input", `\`follow\` is at most ${FOLLOW_MAX} of what was found`);
    if (body.channel !== undefined) await mayPost(body.channel, row.by);
    audit(conn.server.name, login, "release_checks_changed", { app: row.app });
    return json(await state((await kept("set", { channel: body.channel, follow })).row));
  }
  if (method === "POST") {
    // Its timer can only be set once both its accounts are there, so the first look sets it, and each one after leaves it so.
    const daily = `${org.at}/apps/${seg(row.app)}/schedules/daily`;
    await ask(conn, "PATCH", daily, CHANGE, { body: { enabled: true, scope: "app" } });
    await ask(conn, "POST", `${daily}/run`, CHANGE);
    audit(conn.server.name, login, "release_checks_run", { app: row.app });
    return json(await state((await kept("started")).row));
  }
  if (method === "DELETE" && rest === "") {
    // One that somebody already removed among the connectors is off all the same.
    await ask(conn, "DELETE", `${org.at}/apps/${seg(row.app)}`, CHANGE).catch((e) => {
      if (!(e instanceof Upstream) || e.code !== "not_found") throw e;
    });
    await kept("drop", { app: row.app });
    audit(conn.server.name, login, "release_checks_off", { app: row.app });
    return noContent();
  }
  return fail(405, "method_not_allowed", "this takes GET, POST, PATCH or DELETE");
}
