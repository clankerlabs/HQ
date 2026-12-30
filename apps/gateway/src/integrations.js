// The integrations: outside systems a person uses from HQ with their own account there
// (`integrations[]` of the fleet file; docs/integrations.md). One client for all of them: every
// call below is on that page, so an integration is anything that answers it, and no name of one is
// written here.
//
//   GET    /integrations/:name                     {organization, canManage, manages, managers?, apps: [App]}: `manages` when
//                                                  its apps are managed from here too (src/integrations-manage.js);
//                                                  `managers`, the logins who may add apps, of the tools server beside
//                                                  this gateway
//   GET    /integrations/:name/catalog[?search=]   {entries: [{id, name, description, way?, url?}]}: what can be added.
//                                                  `way` is how its account is connected: sign-in, token, either or none;
//                                                  one with a `url` is added as the server at that address
//   POST   /integrations/:name/apps                {entry, name, workspace?}: adds one from the catalog. 201 App.
//                                                  `workspace`: whose board gets the tasks of the release checks
//                                                  (src/release-checks.js), the one entry that is this server's own
//   DELETE /integrations/:name/apps/:app            removes one, with the accounts only it used. 204
//   POST   /integrations/:name/apps/:app/accounts/:requirement
//                                                  begins connecting an account: 201 Connection
//   GET    /integrations/:name/connections/:id     Connection
//   POST   /integrations/:name/connections/:id/fields   {method, fields}: the account is saved: Connection
//   POST   /integrations/:name/connections/:id/sign-in  {method}: {id, status, url}, the service's own sign-in page;
//                                                  or completed at once, with no page to go to
//   POST   /integrations/:name/connections/:id/client   {method, clientId, clientSecret}: the team's own OAuth app
//                                                  at that service, which its managers save once. Connection
//   POST   /integrations/:name/connections/:id/app[/made]   the same, made with a button: src/team-apps.js
//   DELETE /integrations/:name/accounts/:account   removes an account. 204
//   GET    /integrations/:name/workflows           {workflows: [{app, appName, name, description, input}], unread}
//   GET    /integrations/:name/runs                {runs: [Run], unread}: newest first
//   GET    /integrations/:name/schedules           {schedules: [{app, appName, ...Schedule}], unread, canManage}: every app's timers (src/integrations-manage.js)
//   POST   /integrations/:name/apps/:app/runs/:run/stop    Run
//   POST   /w/:ws/integrations/:name/runs          {app, workflow, input?, channel, threadId?}, with an
//                                                  `Idempotency-Key`: starts a run and says so in the channel
//                                                  (or thread), as the person. 201 {run, posted, message?}
//
// App  {id, name, accounts: [{id, label}], needs: [{requirement, name, shared, connected}], starts?}: `starts` when
//      it is there to work by itself, so connecting it turns its schedules on; `shared` is an
//      account everyone there uses, otherwise it is the person's own.
// Connection {id, status, app, target?: {app, requirement}} with status pending, completed or expired; a pending one has
//      `methods` ([Method]), or `url` when the integration names no method: its own page, where the person finishes. A
//      completed one has `account`, whose it is.
// Method {id, kind: "fields", label, fields: [Field]}: what to type in (src/fields.js), or
//      {id, kind: "sign-in", label, ready, setup?: {redirectUri, guide, clientId, making?, install?}}: `ready` false until the team's
//      OAuth app is saved; `setup` is there for a manager, where the service needs one; `making`: how much of it the service
//      does itself (`makingOf`, src/team-apps.js); `install`: it is made and has no projects yet (`pendingInstall` there).
// Run  {id, app, workflow, status, createdAt, error?}; status is one of RUN_STATUSES.
// `unread` names the apps that did not answer, so a list is never quietly shorter than it is.
//
// NOTHING IS KEPT HERE. The organization, the apps, a connection's progress and a run's state are
// read from the integration each time; the one thing stored is the person's connection to it
// (src/connect.js). So there is no copy to disagree with, and no state here to move.
//
// WHOSE CREDENTIAL, AND WHERE IT MAY GO. The person's own OAuth access token (refreshed there,
// never handed out): the pod broker does not list it and no pod holds it. It is put in one
// `Authorization` header and dropped; it is not in an answer, a log line or an error. The ONLY
// address it goes to is the declared `api` -- never a URL a request or an answer carries.
//
// EVERY CALL has a timeout and a byte cap, follows no redirect, and a refusal is mapped to a short
// gateway error (the integration's own text is never repeated, except why a run of its own failed):
// not connected or a revoked token -> 409 `not_connected` with a `connect` hint; the person's team
// has no access there (ACCESS_REQUIRED, ORG_MEMBERSHIP_REQUIRED) -> 403 `access_required`, and the
// stored connection is cleared, since the integration no longer honours it; any other 403 -> 403
// `scope_missing` with the hint, or `manager_only` for a change its owners and admins make.
//
// STARTING ONCE. The `Idempotency-Key` goes on as the run's own `key` (hashed with the login, so
// two people never share one), and the integration answers
// the run that key started the first time; the announcement's id is the run's, and the board
// answers a repeated id with the message that landed. So a repeat starts nothing and posts nothing.

import { AuthError, authenticate, sha256 } from "./auth.js";
import { integrationConnection } from "./connect.js";
import { clean, fieldsOf, isObject } from "./fields.js";
import { CHANGE, ID_RE, NAME_MAX, READ, RUN, Upstream, ask, audit, connectHint, enc, fail, idOf, json, listOf, need, noContent, seg } from "./integration-call.js";
import { addReleaseChecks, isOwnKey, isReleaseChecks, releaseChecksEntry } from "./release-checks.js";
import { MANAGE_ROUTES, SIGN_IN_SERVERS, addServer, noteAsks, schedulesOf, shareWithEveryone, wayOf } from "./integrations-manage.js";
import { beginApp, installed, makingOf, pendingInstall, takeApp } from "./team-apps.js";
import { isHosted, managersOf } from "./tools.js";

export const RUN_LIMIT = 10;
const RUN_WINDOW_MS = 10 * 60 * 1000;
const REQUEST_MAX_BYTES = 20 * 1024;
const INPUT_MAX_BYTES = 16 * 1024;
const MAX_FIELDS = 20;
const MAX_WORKFLOWS = 200;
/** The most apps asked for their workflows or runs, and how many at a time. */
const MAX_APPS_ASKED = 100;
const APPS_AT_ONCE = 8;
const RUNS_PER_APP = 20;
const MAX_RUNS = 50;
const CATALOG_LIMIT = 50;
const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_RE = /^[\x21-\x7e]{1,128}$/;
// A board's channel: lower-case segments joined by `/`.
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
/** A workflow's name is its app's own words, spaces and all, and is only ever sent as a field. */
const workflowName = (v) => typeof v === "string" && /^(?!\.{1,2}$)[^\u0000-\u001f\u007f]{1,200}$/.test(v) && v.trim() !== "";
/** A manager's instructions for making the OAuth app at a service, in Markdown. */
const GUIDE_MAX = 8000;
/** A run's status, in the API's own words: the first four are still going, the last three are how it ended. */
export const RUN_STATUSES = Object.freeze(["queued", "running", "waiting", "paused", "complete", "errored", "terminated"]);
const CONNECTION_STATUSES = Object.freeze(["pending", "completed", "expired"]);
/** What `refuse` calls an answer about the person's connection, whatever was asked with it. */
const CONNECTION_REFUSALS = Object.freeze(["not_connected", "access_required", "scope_missing"]);
const MANAGER_ROLES = Object.freeze(["owner", "admin"]);


/** A JSON Schema object's fields as a short list; null when it declares none. */
export function inputSummary(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x) => typeof x === "string") : []);
  const fields = [];
  for (const [name, def] of Object.entries(schema.properties)) {
    if (fields.length >= MAX_FIELDS) break;
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) continue;
    const d = def && typeof def === "object" ? def : {};
    const type = Array.isArray(d.type) ? d.type.filter((t) => typeof t === "string").join("|") : typeof d.type === "string" ? d.type : "string";
    fields.push({ name, type: clean(type, 32) || "string", description: clean(d.description, 200), required: required.has(name) });
  }
  return fields.length ? { fields } : null;
}

/** What an app asks for, from its `requirements.accounts`, with whether each is met. */
function needsOf(app, linked) {
  const accounts = app.requirements?.accounts;
  if (!isObject(accounts)) return [];
  return Object.entries(accounts).flatMap(([requirement, def]) => {
    if (!ID_RE.test(requirement) || !isObject(def) || isOwnKey(requirement, def)) return [];
    const shared = def.scope === "app";
    // A shared account's link names its requirement; a person's own names only the account, so its provider says which.
    const connected = linked.some((l) => (l.requirement === null ? !shared && l.provider === def.provider : l.requirement === requirement));
    return [{ requirement, name: clean(def.definition?.name, NAME_MAX) || requirement, shared, connected }];
  });
}

/** One app as the web app reads it; null for one that carries no id. `linked`: {app, account, label, provider, requirement | null}. */
function appOf(app, linked) {
  const id = idOf(app.id);
  if (!id) return null;
  const mine = linked.filter((l) => l.app === id && !isOwnKey(l.requirement, app.requirements?.accounts?.[l.requirement]));
  return { id, name: clean(app.name, NAME_MAX) || id, accounts: mine.map((l) => ({ id: l.account, label: l.label })), needs: needsOf(app, mine), ...(isReleaseChecks(app) ? { starts: true } : {}) };
}

/** Every account linked to an app: the shared ones (`appLinks`), and the person's own (`links`). */
function linksOf(conn, body) {
  const accounts = new Map(listOf(conn, body.accounts).map((a) => [a.id, a]));
  const link = (l, requirement) => {
    const app = idOf(l.app);
    const account = idOf(l.account);
    if (!app || !account) return [];
    const known = accounts.get(account);
    return [{ app, account, label: clean(l.label ?? known?.label, NAME_MAX) || account, provider: l.provider ?? known?.provider ?? null, requirement }];
  };
  return [...listOf(conn, body.appLinks).flatMap((l) => link(l, String(l.requirement))), ...listOf(conn, body.links).flatMap((l) => link(l, null))];
}

function runOf(run) {
  const id = idOf(run.id);
  const app = idOf(run.app);
  const createdAt = Date.parse(run.createdAt);
  if (!id || !app || !RUN_STATUSES.includes(run.status) || !Number.isFinite(createdAt)) return null;
  const error = run.status === "errored" ? clean(run.failure?.message, 300) : "";
  return { id, app, workflow: clean(run.workflow, NAME_MAX), status: run.status, createdAt: new Date(createdAt).toISOString(), ...(error ? { error } : {}) };
}

const connectionOf = (conn, body) => {
  const status = body.state?.status;
  return { id: need(conn, idOf(body.id)), status: need(conn, CONNECTION_STATUSES.includes(status) ? status : null) };
};

/** A page a person goes on to while connecting an account: https, or http when the integration is itself on this machine. */
function pageOf(conn, v) {
  if (typeof v !== "string" || !URL.canParse(v)) return null;
  const u = new URL(v);
  const local = new URL(conn.server.api).protocol === "http:";
  return (u.protocol === "https:" || (local && u.protocol === "http:")) && !u.username && !u.password ? u.toString() : null;
}

/** A workflow's name as it appears in a chat message: one line, no `@` (a mention would dispatch an agent), no markup that reads as a link. */
export function messageName(name, or) {
  const t = clean(String(name ?? ""), NAME_MAX).replace(/@/g, "").replace(/[\[\]()<>`*_~|\\]/g, "").trim();
  return t || or;
}

// ---- what is asked --------------------------------------------------------------------

/** Who the person is there: the organization every other path names, and whether they may change its shared accounts. */
async function contextOf(conn) {
  const body = await ask(conn, "GET", "/context", READ);
  const id = need(conn, idOf(body.organization));
  return { id, name: clean(body.slug, NAME_MAX) || id, canManage: MANAGER_ROLES.includes(body.role), at: `/organizations/${seg(id)}` };
}

const sameOrigin = (a, b) => typeof a === "string" && URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;

async function appsOf(conn, org) {
  const body = await ask(conn, "GET", `${org.at}/inventory`, READ);
  const linked = linksOf(conn, body);
  // An app with no active version has nothing to connect or to run yet, and the one an integration makes from its own
  // API is for administering it: neither is an app of the team's.
  const own = (a) => sameOrigin(a.copiedFrom?.reference, conn.server.api);
  return listOf(conn, body.apps).flatMap((a) => (a.activeVersion === null || own(a) ? [] : (appOf(a, linked) ?? [])));
}

/** What one app is asked, for every app, a few at a time: the answers, and the names of the apps that gave none. */
async function fromEachApp(conn, org, read) {
  const apps = await appsOf(conn, org);
  const queue = apps.slice(0, MAX_APPS_ASKED);
  const unread = apps.slice(MAX_APPS_ASKED).map((a) => a.name);
  const found = [];
  const next = async () => {
    for (let app = queue.shift(); app; app = queue.shift()) {
      try {
        found.push(...(await read(app)));
      } catch (e) {
        // One app that refuses or fails is named; a refusal of the connection itself is everyone's.
        if (!(e instanceof Upstream) || CONNECTION_REFUSALS.includes(e.code)) throw e;
        unread.push(app.name);
      }
    }
  };
  await Promise.all(Array.from({ length: APPS_AT_ONCE }, next));
  return { found, unread };
}

/** An app that still needs an account has no workflows to run: the API refuses the list (409), so it is not asked. */
const workflowsOf = async (conn, org, app) =>
  app.needs.some((n) => !n.connected) ? [] :
  listOf(conn, await ask(conn, "GET", `${org.at}/apps/${seg(app.id)}/workflows`, READ)).flatMap((w) =>
    workflowName(w.name) ? [{ app: app.id, appName: app.name, name: w.name, description: clean(w.description, 300), input: inputSummary(w.inputSchema) }] : [],
  );

const runsOf = async (conn, org, app) => {
  const page = await ask(conn, "GET", `${org.at}/apps/${seg(app.id)}/workflow-runs?limit=${RUNS_PER_APP}`, RUN);
  return listOf(conn, page.items).flatMap((r) => runOf(r) ?? []);
};

// ---- the routes -------------------------------------------------------------------

async function storeCall(env, body) {
  const r = await env.AUTH.get(env.AUTH.idFromName("auth")).fetch("https://auth/", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`auth store: ${r.status}`);
  return r.json();
}

async function readBody(request, max = REQUEST_MAX_BYTES) {
  const text = await request.text();
  if (enc.encode(text).length > max) return { error: fail(413, "too_large", "the request is too large") };
  if (!text) return { body: {} };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: fail(400, "bad_json", "the body must be a JSON object") };
    return { body: v };
  } catch {
    return { error: fail(400, "bad_json", "the body must be JSON") };
  }
}

const absentOrString = (v, re) => v === undefined || v === null || v === "" || (typeof v === "string" && re.test(v));

/**
 * Posts the announcement of a run that has started, as the person. Never throws: the run exists
 * whether or not the board took the message, so a board that cannot be reached is an unposted
 * announcement beside the run (`posted: false`), never a failed launch that a retry would repeat.
 */
export async function announceRun(board, input) {
  try {
    const post = await board("POST", "/messages", input);
    if (!post.ok) {
      post.body?.cancel?.();
      return { posted: false, status: post.status, message: null };
    }
    const message = await post.json().then((body) => body?.message ?? null, () => null);
    return { posted: true, status: post.status, message };
  } catch {
    return { posted: false, status: 502, message: null };
  }
}

/** The connection an integration is called with, or why there is none (an Upstream, thrown). */
async function connectionFor(env, login, name) {
  const c = await integrationConnection(env, login, name);
  if (c.state === "ok") return { ...c, manages: c.server.manage === true };
  if (c.state === "off") throw new Upstream(503, "not_configured", "connected services are not configured on this server");
  if (c.state === "unknown") throw new Upstream(404, "unknown_server", "this server has no such integration");
  const ended = c.state === "expired";
  throw new Upstream(409, "not_connected", ended ? `the connection to ${c.server.label} ran out: connect it again` : `connect ${c.server.label} first`, { ...(ended ? { reason: "expired" } : {}), connect: connectHint(c.server) });
}

/** Runs `handle` for a signed-in PERSON and answers what it refuses. */
async function answer(env, name, principal, handle) {
  if (!principal) return fail(401, "unauthorized", "sign in first");
  // The connection is a person's: an agent's token never acts as its owner at an integration.
  if (principal.agent !== principal.login) return fail(403, "person_only", "only a person's own token uses an integration");
  const { login } = principal;
  try {
    return await handle(login);
  } catch (e) {
    if (!(e instanceof Upstream)) throw e;
    audit(name, login, `refused:${e.code}`);
    // Access not granted: the integration no longer honours this person's connection, so it is
    // cleared (best effort) and Settings reads Not connected. Nothing of the answer is kept.
    if (e.code === "access_required") {
      await storeCall(env, { op: "connect_delete", login, name, reason: "access_refused" }).catch(() => null);
      await storeCall(env, { op: "connect_refuse", login, name }).catch(() => null);
    }
    return fail(e.status, e.code, e.message, e.extra, e.extra.retry_after_s ? { "retry-after": String(e.extra.retry_after_s) } : {});
  }
}

const catalog = async (conn, org, _args, { url }) => {
  const search = (url.searchParams.get("search") ?? "").slice(0, 100);
  const entries = await ask(conn, "GET", `${org.at}/catalog?${new URLSearchParams({ search, limit: String(CATALOG_LIMIT) })}`, READ);
  const own = conn.manages && org.canManage ? releaseChecksEntry(conn.env) : null;
  const wanted = own && own.name.toLowerCase().includes(search.trim().toLowerCase());
  return json({
    entries: [...(wanted ? [own] : []), ...listOf(conn, entries).flatMap((x) => {
      // The one an integration makes from its own API is for administering it, which is done here.
      if (!idOf(x.id) || sameOrigin(x.id, conn.server.api)) return [];
      const way = wayOf(x.auth);
      const entry = { id: x.id, name: clean(x.name, NAME_MAX) || x.id, description: clean(x.description, 300), ...(way ? { way } : {}) };
      const server = conn.manages && way === "token" && Object.hasOwn(SIGN_IN_SERVERS, x.id) ? SIGN_IN_SERVERS[x.id] : null;
      return server ? [{ ...entry, id: server, way: "sign-in", url: server }, entry] : [entry];
    })],
  });
};

const install = async (conn, org, _args, { body, login, team }) => {
  const name = clean(body.name, NAME_MAX);
  if (!idOf(body.entry) || !name) return fail(400, "bad_entry", "`entry` and `name` are an app of the catalog");
  // The one entry that is this server's own is made from its files, and is read again once it has its key.
  const own = conn.manages && body.entry === releaseChecksEntry(conn.env)?.id;
  const app = own
    ? await ask(conn, "GET", `${org.at}/apps/${seg(await addReleaseChecks(conn, org, body.workspace, team))}`, READ)
    : await ask(conn, "POST", `${org.at}/apps/install`, CHANGE, { body: { entry: body.entry, name } });
  if (conn.manages) await shareWithEveryone(conn, org, need(conn, idOf(app.id)));
  audit(conn.server.name, login, "app_added");
  return json(need(conn, appOf(app, [])), 201);
};

const installServer = async (conn, org, _args, { body, login }) => {
  const name = clean(body.name, NAME_MAX);
  const { url } = body;
  if (!name || typeof url !== "string" || url.length > 2048 || !URL.canParse(url) || new URL(url).protocol !== "https:") return fail(400, "bad_server", "`name`, and `url`, an https address");
  const { app, refused } = await addServer(conn, org, { name, url });
  if (refused) return refused;
  audit(conn.server.name, login, "server_added");
  return json(need(conn, appOf(app, [])), 201);
};

/** How the team signs in to a service: with an OAuth app it saves once, or with none to save. */
async function signInSetup(conn, org, provider, method) {
  const setup = await ask(conn, "GET", `${org.at}/providers/${seg(need(conn, idOf(provider?.id)))}/oauth/${seg(method)}/setup`, READ);
  const clients = listOf(conn, setup.clients).filter((c) => idOf(c.id));
  return { automatic: setup.mode === "automatic", issuer: setup.issuer, client: clients[0] ?? null };
}

/** One way to connect an account, as the app draws it. */
async function methodOf(conn, org, body, [id, auth]) {
  const { provider } = body;
  if (auth.type === "secrets") {
    const plain = new Set(Array.isArray(auth.plain) ? auth.plain : []);
    return { id, kind: "fields", label: clean(auth.label, NAME_MAX), fields: need(conn, fieldsOf(auth.fields, (name) => !plain.has(name))) };
  }
  const { automatic, issuer, client } = await signInSetup(conn, org, provider, id);
  const guide = typeof auth.clientGuide === "string" ? auth.clientGuide.slice(0, GUIDE_MAX) : "";
  const way = { id, kind: "sign-in", label: clean(provider.definition.name, NAME_MAX), ready: automatic || client !== null };
  if (automatic || !org.canManage) return way;
  const redirectUri = need(conn, pageOf(conn, body.redirectUri));
  const making = makingOf(conn, { issuer, auth, redirectUri });
  const install = making?.by === "button" ? await pendingInstall(conn, client?.clientId) : null;
  return { ...way, setup: { redirectUri, guide, clientId: clean(client?.clientId, 200), ...(making ? { making } : {}), ...(install ? { install } : {}) } };
}

/** A connection as the app shows it: how the account can be given here, or the page of the integration's for it. */
async function formOf(conn, org, body) {
  const { target } = body;
  const at = {
    ...connectionOf(conn, body),
    app: clean(target?.name, NAME_MAX),
    // What it is for, so that it can be started again.
    ...(idOf(target?.app) && idOf(target.requirement) ? { target: { app: target.app, requirement: target.requirement } } : {}),
  };
  if (at.status === "completed") return { ...at, account: clean(body.state.account?.label, NAME_MAX) };
  if (at.status === "expired") return at;
  const auth = body.provider?.definition?.auth;
  const ways = isObject(auth) ? Object.entries(auth) : [];
  if (!ways.length) return { ...at, url: need(conn, pageOf(conn, body.url)) };
  return { ...at, methods: await Promise.all(ways.map((m) => methodOf(conn, org, body, m))) };
}

const readConnection = (conn, org, id) => ask(conn, "GET", `${org.at}/connections/${seg(id)}`, READ);

/** The way of connecting a request names, of those the connection offers. */
function authOf(conn, body, method, type) {
  const auth = body.provider?.definition?.auth;
  const found = isObject(auth) && typeof method === "string" && Object.hasOwn(auth, method) ? auth[method] : null;
  if (found?.type !== type) throw new Upstream(400, "invalid_input", `${conn.server.label} does not connect that account this way`);
  return found;
}

const giveFields = async (conn, org, [id], { body, login }) => {
  if (!isObject(body.fields)) return fail(400, "invalid_input", "`fields` is what the account is connected with");
  authOf(conn, await readConnection(conn, org, id), body.method, "secrets");
  await ask(conn, "POST", `${org.at}/connections/${seg(id)}/submit`, CHANGE, { body: { method: body.method, fields: body.fields } });
  audit(conn.server.name, login, "account_connected");
  return json(await formOf(conn, org, await readConnection(conn, org, id)));
};

const signInThere = async (conn, org, [id], { body, login }) => {
  const connection = await readConnection(conn, org, id);
  authOf(conn, connection, body.method, "oauth2");
  const { automatic, client } = await signInSetup(conn, org, connection.provider, body.method);
  if (!automatic && !client) return fail(409, "client_needed", "a manager saves the team's OAuth app for this service first");
  const started = await ask(conn, "POST", `${org.at}/connections/${seg(id)}/oauth/start`, CHANGE, { body: { method: body.method, client: client ? { id: client.id } : { automatic: true } } });
  audit(conn.server.name, login, "account_sign_in");
  if (started.status === "completed") return json({ id, status: "completed" });
  return json({ id, status: "pending", url: need(conn, pageOf(conn, started.authorizationUrl)) });
};

/** Saves the team's OAuth app for one way of connecting: everyone signs in through it, that is what it is for. */
async function keepClient(conn, org, connection, method, app) {
  authOf(conn, connection, method, "oauth2");
  const { issuer, client } = await signInSetup(conn, org, connection.provider, method);
  if (client) {
    // A change names the version it was made from, so that two managers never write over each other unseen.
    const { clients } = await ask(conn, "GET", `${org.at}/oauth-clients`, READ);
    const revision = listOf(conn, clients).find((c) => c.client?.id === client.id)?.access?.revision;
    await ask(conn, "PATCH", `${org.at}/oauth-clients/${seg(client.id)}`, CHANGE, { body: { ...app, revision: need(conn, revision) } });
  } else await ask(conn, "POST", `${org.at}/oauth-clients`, CHANGE, { body: { issuer, ...app, audience: { kind: "everyone" } } });
  audit(conn.server.name, conn.person.login, client ? "client_changed" : "client_saved");
}

const saveClient = async (conn, org, [id], { body }) => {
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
  if (!clientId || clientId.length > 1024 || clientSecret.length > 4096) return fail(400, "invalid_input", "`clientId` is the OAuth app's, and `clientSecret` its secret when it has one");
  const connection = await readConnection(conn, org, id);
  await keepClient(conn, org, connection, body.method, { clientId, clientSecret: clientSecret || null });
  return json(await formOf(conn, org, connection));
};

const makeClient = async (conn, org, [id], { body }) => {
  const connection = await readConnection(conn, org, id);
  const auth = authOf(conn, connection, body.method, "oauth2");
  const { setup } = await methodOf(conn, org, connection, [body.method, auth]);
  if (!setup) return fail(403, "manager_only", "only a manager makes the team's app for this service");
  if (setup.making?.by !== "button") return fail(400, "invalid_input", "that service makes no app this way");
  return json(await beginApp(conn, { connection: id, method: body.method, owner: body.owner ?? "", redirectUri: setup.redirectUri }));
};

const clientMade = async (conn, org, [id], { body }) => {
  const connection = await readConnection(conn, org, id);
  const { method, clientId, clientSecret } = await takeApp(conn, { connection: id, code: body.code, state: body.state });
  await keepClient(conn, org, connection, method, { clientId, clientSecret });
  return noContent();
};

const clientInstalled = async (conn, org, [id]) => {
  const form = await formOf(conn, org, await readConnection(conn, org, id));
  const setup = form.methods?.find((m) => m.setup?.install)?.setup;
  if (setup) await installed(conn, setup.clientId);
  return noContent();
};

const connectAccount = async (conn, org, [app, requirement], { login }) => {
  // Which kind of account it is comes from the app itself, so nobody shares one by mistake.
  const found = appOf(await ask(conn, "GET", `${org.at}/apps/${seg(app)}`, READ), [])?.needs.find((n) => n.requirement === requirement);
  if (!found) return fail(404, "not_found", "that app asks for no such account");
  const scope = found.shared ? "app" : "user";
  const body = await ask(conn, "POST", `${org.at}/apps/${seg(app)}/accounts/${scope}/${seg(requirement)}/connections`, CHANGE, { body: {} });
  audit(conn.server.name, login, "account_started");
  return json(await formOf(conn, org, body), 201);
};

/** `method path` under `/integrations/:name`, and what answers it. */
const ROUTES = [
  ["GET", /^$/, async (conn, org) => json({ organization: { id: org.id, name: org.name }, canManage: org.canManage, manages: conn.manages, ...(isHosted(conn.env, conn.server.url) ? { managers: managersOf(conn.env) } : {}), apps: await appsOf(conn, org) })],
  ["GET", /^\/catalog$/, catalog],
  ["POST", /^\/apps$/, install],
  ["POST", /^\/apps\/([^/]+)\/accounts\/([^/]+)$/, connectAccount],
  [
    "DELETE",
    /^\/apps\/([^/]+)$/,
    async (conn, org, [id], { login }) => {
      await ask(conn, "DELETE", `${org.at}/apps/${seg(id)}`, CHANGE);
      audit(conn.server.name, login, "app_removed");
      return noContent();
    },
  ],
  ["GET", /^\/connections\/([^/]+)$/, async (conn, org, [id]) => json(await formOf(conn, org, await readConnection(conn, org, id)))],
  ["POST", /^\/connections\/([^/]+)\/fields$/, giveFields],
  ["POST", /^\/connections\/([^/]+)\/sign-in$/, signInThere],
  ["POST", /^\/connections\/([^/]+)\/client$/, saveClient],
  ["POST", /^\/connections\/([^/]+)\/app$/, makeClient],
  ["POST", /^\/connections\/([^/]+)\/app\/made$/, clientMade],
  ["POST", /^\/connections\/([^/]+)\/app\/installed$/, clientInstalled],
  [
    "DELETE",
    /^\/accounts\/([^/]+)$/,
    async (conn, org, [id], { login }) => {
      await ask(conn, "DELETE", `${org.at}/accounts/${seg(id)}`, CHANGE);
      audit(conn.server.name, login, "account_removed");
      return noContent();
    },
  ],
  [
    "GET",
    /^\/workflows$/,
    async (conn, org) => {
      const { found, unread } = await fromEachApp(conn, org, (app) => workflowsOf(conn, org, app));
      found.sort((a, b) => a.appName.localeCompare(b.appName) || a.name.localeCompare(b.name));
      return json({ workflows: found.slice(0, MAX_WORKFLOWS), unread });
    },
  ],
  [
    "GET",
    /^\/runs$/,
    async (conn, org) => {
      const { found, unread } = await fromEachApp(conn, org, (app) => runsOf(conn, org, app));
      found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json({ runs: found.slice(0, MAX_RUNS), unread });
    },
  ],
  [
    "POST",
    /^\/apps\/([^/]+)\/runs\/([^/]+)\/stop$/,
    async (conn, org, [app, run], { login }) => {
      const ended = await ask(conn, "POST", `${org.at}/apps/${seg(app)}/workflow-runs/${seg(run)}/terminate`, RUN, { body: {} });
      audit(conn.server.name, login, "run_stopped", { run });
      return json(need(conn, runOf(ended)));
    },
  ],
];

/** Those only an integration that is managed from here takes. */
const MANAGED = [
  ["POST", /^\/servers$/, installServer],
  [
    "GET",
    /^\/schedules$/,
    async (conn, org, _args, { login }) => {
      const { found, unread } = await fromEachApp(conn, org, async (app) => {
        const schedules = await schedulesOf(conn, org, app.id);
        await noteAsks(conn, login, app, schedules);
        return schedules.map((s) => ({ app: app.id, appName: app.name, ...s }));
      });
      found.sort((a, b) => a.appName.localeCompare(b.appName) || a.name.localeCompare(b.name));
      return json({ schedules: found, unread, canManage: org.canManage });
    },
  ],
  ...MANAGE_ROUTES,
];

/** The segments a pattern found, decoded; null when one is not an id. */
function argsOf(match) {
  const out = [];
  for (const raw of match.slice(1)) {
    let v;
    try {
      v = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!ID_RE.test(v)) return null;
    out.push(v);
  }
  return out;
}

/** Handles `/integrations/:name...`. A Response, or null when the path is not one. `team(login)`: what `addReleaseChecks` is brought. */
export async function integrationRoutes(env, request, url, team) {
  const m = /^\/integrations\/([^/]+)(\/.*)?$/.exec(url.pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1"));
  if (!m) return null;
  const [, name, rest = ""] = m;
  let principal;
  try {
    principal = await authenticate(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    throw e;
  }
  return answer(env, name, principal, async (login) => {
    const here = [...ROUTES, ...MANAGED].flatMap((route) => {
      const [method, re, handle, max] = route;
      const found = re.exec(rest);
      return found ? [{ method, handle, max, managed: MANAGED.includes(route), args: argsOf(found) }] : [];
    });
    if (!here.length || here.some((r) => !r.args)) return fail(404, "not_found", "not found");
    const route = here.find((r) => r.method === request.method);
    if (!route) return fail(405, "method_not_allowed", `this takes ${here.map((r) => r.method).join(" or ")}`);
    const parsed = request.method === "POST" ? await readBody(request, route.max) : { body: {} };
    if (parsed.error) return parsed.error;
    const conn = { ...(await connectionFor(env, login, name)), env, person: principal, store: (op) => storeCall(env, op) };
    if (route.managed && !conn.manages) return fail(404, "not_managed_here", `${conn.server.label} is managed on its own pages`);
    return route.handle(conn, await contextOf(conn), route.args, { url, login, body: parsed.body, team: team(login) });
  });
}

/**
 * `POST /w/:ws/integrations/:name/runs`: starts a run and announces it on the workspace's board as
 * the person. `board` calls that board as them (null: this server runs none); `appOrigin` is where
 * the web app is, for the link to the run.
 */
export async function startRun(env, request, { name, principal, board, appOrigin }) {
  return answer(env, name, principal, async (login) => {
    if (request.method !== "POST") return fail(405, "method_not_allowed", "a run starts with POST");
    const parsed = await readBody(request);
    if (parsed.error) return parsed.error;
    const b = parsed.body;
    if (!idOf(b.app) || !workflowName(b.workflow)) return fail(400, "bad_workflow", "`app` and `workflow` name what to run");
    if (typeof b.channel !== "string" || b.channel.length > 200 || !CHANNEL_RE.test(b.channel)) return fail(400, "bad_channel", "`channel` names the board channel the run is announced in");
    if (!absentOrString(b.threadId, MESSAGE_ID_RE)) return fail(400, "bad_thread", "`threadId` names a message of that channel");
    const input = b.input ?? {};
    if (!isObject(input)) return fail(400, "bad_input", "`input` is an object of the workflow's fields");
    if (enc.encode(JSON.stringify(input)).length > INPUT_MAX_BYTES) return fail(413, "too_large", `\`input\` is at most ${INPUT_MAX_BYTES} bytes`);
    const key = request.headers.get("idempotency-key");
    if (!KEY_RE.test(key ?? "")) return fail(400, "bad_idempotency_key", "`Idempotency-Key` is needed: 1 to 128 visible characters, no spaces");
    if (!board) return fail(501, "board_unavailable", "this server runs no boards to announce a run on");

    const conn = await connectionFor(env, login, name);
    const org = await contextOf(conn);

    // The person must be able to post where the run is announced: the board is asked, as them,
    // before anything is started. A board or a channel that is not theirs is the same refusal.
    const seen = await board("GET", `/grants/explain?channel=${seg(b.channel)}`);
    const may = seen.ok ? await seen.json().catch(() => null) : (seen.body?.cancel?.(), null);
    if (!may || !Array.isArray(may.can) || !may.can.includes("post")) {
      return fail(seen.status === 404 ? 404 : 403, seen.status === 404 ? "no_channel" : "not_allowed", "no such channel for you");
    }

    // The hit RESERVES one run of the window (so runs asked for together cannot all find room); it
    // is given back by any start that did not happen.
    const rate = { key: `integration-run:${login}` };
    const hit = await storeCall(env, { op: "rate_hit", ...rate, limit: RUN_LIMIT, window_ms: RUN_WINDOW_MS });
    if (!hit.ok) throw new Upstream(429, "rate_limited", `at most ${RUN_LIMIT} runs every ${RUN_WINDOW_MS / 60000} minutes`, { retry_after_s: hit.retry_after_s });
    let run;
    try {
      run = need(conn, runOf(await ask(conn, "POST", `${org.at}/apps/${seg(b.app)}/workflow-runs`, RUN, { body: { workflow: b.workflow, input, key: await sha256(`${login}\0${key}`) } })));
    } catch (e) {
      await storeCall(env, { op: "rate_release", ...rate, id: hit.id }).catch(() => null);
      throw e;
    }
    audit(name, login, "started", { workflow: b.workflow, run: run.id });

    // The run is already started: a failure to post is reported beside it, never instead of it.
    const where = isHosted(env, conn.server.url) ? "" : ` on ${messageName(conn.server.label, name)}`;
    const what = `Started ${messageName(b.workflow, "an automation")}${where}`;
    const text = appOrigin ? `${what}: [see its progress](${appOrigin}/you/automations)` : what;
    const id = `run-${run.id}`.slice(0, 128);
    const sent = await announceRun(board, b.threadId ? { re: b.threadId, text, id } : { channel: b.channel, text, id });
    if (!sent.posted) audit(name, login, "announce_failed", { status: sent.status });
    return json({ run, posted: sent.posted, ...(sent.message ? { message: sent.message } : {}) }, 201);
  });
}
