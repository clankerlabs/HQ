// Managing the apps of an integration (src/integrations.js, whose rules hold here too): what an integration's own
// administration pages would be opened for, in the app instead. Only an integration that takes these calls has them
// (`manages`): the tools server this host runs, or one declared with `manage: true`.
//
//   POST   /integrations/:name/servers {name, url}    adds the MCP server at `url`, when people sign in to it or it
//                                                     asks for nothing. 201 App; 400 `needs_token` when it wants a token
//   GET    /integrations/:name/apps/:app              Managed: who may use it, its timers, its webhooks
//   POST   /integrations/:name/apps/:app/access {who, groups?, revision}      Managed
//   POST   /integrations/:name/apps/:app/schedules/:schedule {on, ask?}       Managed
//   POST   /integrations/:name/apps/:app/schedules/:schedule/run              Managed: once, now
//   POST   /integrations/:name/apps/:app/webhooks/:webhook/settings {account, values}   Managed
//   POST   /integrations/:name/apps/:app/webhooks/:webhook/retry              Managed: `:webhook` is its id here
//   GET    /integrations/:name/apps/:app/code         Code
//   POST   /integrations/:name/apps/:app/code {revision, path, content}       {live, problem?, code: Code}: saved, and
//                                                     put to use when it builds; what is in use stays when it does not
//   POST   /integrations/:name/apps/:app/versions/:version                    Code: that version is in use again
//   GET    /integrations/:name/activity[?app&status&cursor]   {calls: [Call], next}: a manager's list is everyone's
//   GET    /integrations/:name/groups                 {groups: [Group], people: [{id, name}]}
//   POST   /integrations/:name/groups {name, people}           201 Group
//   POST   /integrations/:name/groups/:group {name, people, revision}         Group
//   DELETE /integrations/:name/groups/:group          204
//
// Managed   {id, name, canManage, access: {who: "everyone" | "groups" | "creator", groups, revision}, groups?,
//            schedules: [Schedule], webhooks: [Webhook]}
// Schedule  {name, shared, on, ask, every? | cron?, timezone?, nextAt, running, waiting, needsAccount, last?}: `shared` runs for
//           everyone and is a manager's; otherwise it is the person's own. `waiting` is the run that asks them something
// Webhook   {name, account, accountLabel, settings: {fields | null} | null, id?, status?, failed?}: `id` once it is
//           made; no `settings`: it is over, and only has to be removed at the service. `fields` null: cannot be drawn
// Code      {revision, canEdit, files: [{path, text | null}], versions: [{id, at, live}]}
// Call      {id, at, app, tool, who, status}

import { CHANGE, NAME_MAX, READ, ask, audit, call, fail, idOf, json, listOf, need, noContent, refuse, seg } from "./integration-call.js";
import { clean, fieldsOf, isObject } from "./fields.js";
import { authCall } from "./auth.js";
import { isHosted, toolsSettings } from "./tools.js";
import { toolsAdminEmail } from "../lib/tools-admin.mjs";

const CODE_MAX_BYTES = 512 * 1024;
const MAX_PEOPLE = 1000;
const CALLS_PER_PAGE = 50;
const RUNS_READ = 20;
const MAX_VERSIONS = 20;
const PROBLEM_MAX = 1000;
const AUDIENCES = Object.freeze({ everyone: "everyone", groups: "groups", creator: "private" });
const WHO = Object.freeze({ everyone: "everyone", groups: "groups", private: "creator" });
const CALL_STATUSES = Object.freeze(["succeeded", "failed", "denied", "expired", "awaiting-approval"]);

const appAt = (org, app) => `${org.at}/apps/${seg(app)}`;
const when = (v) => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

// ---- services people sign in to by their own server -----------------------------------------------

/**
 * Services whose catalog app asks for a token while the service itself runs a server people sign in to: added by
 * that address, nobody is asked for a token. Each was read to publish an OAuth sign-in that any client may register
 * with. Keyed by the app's id in the catalog, which is offered beside it.
 */
export const SIGN_IN_SERVERS = Object.freeze({
  apollo: "https://mcp.apollo.io/mcp",
  customerio: "https://mcp.customer.io/mcp",
  fireflies: "https://api.fireflies.ai/mcp",
  grafana: "https://mcp.grafana.com/mcp",
  incidentio: "https://mcp.incident.io/mcp",
  resend: "https://mcp.resend.com/mcp",
  shortcut: "https://mcp.shortcut.com/mcp",
  stripe: "https://mcp.stripe.com",
  tavily: "https://mcp.tavily.com/mcp",
  vercel: "https://mcp.vercel.com",
});

/** How an account of a catalog entry is connected: by signing in, with a token, either, or not at all; null when it does not say. */
export function wayOf(auth) {
  if (!Array.isArray(auth)) return null;
  const has = (kind) => auth.some((a) => a?.kind === kind);
  if (has("oauth2")) return has("secrets") ? "either" : "sign-in";
  return has("secrets") ? "token" : "none";
}

/** Adds the server at an address as an app everyone may use: {app}, the app as the integration answers it, or {refused}. */
export async function addServer(conn, org, { name, url }) {
  const r = await call(conn, "POST", `${org.at}/apps/import`, { body: { source: { kind: "mcp", name, url } } });
  if (r.status === 422 && r.body?._tag === "CatalogImportFailed") {
    const token = r.body.detection?._tag === "CredentialsRequired";
    return { refused: token ? fail(400, "needs_token", "that server takes a token and offers no sign-in") : fail(400, "unusable_server", "no server that people sign in to answered at that address") };
  }
  if (!r.ok) refuse(conn, r, CHANGE);
  await shareWithEveryone(conn, org, need(conn, idOf(r.body?.id)));
  return { app: r.body };
}

// ---- who may use an app --------------------------------------------------------------------------

const accessOf = (conn, body) => {
  const who = need(conn, WHO[body.audience?.kind] ?? null);
  return { who, groups: who === "groups" ? body.audience.groups.filter(idOf) : [], revision: need(conn, idOf(body.revision)) };
};

/** An app is added for the team: until a manager says otherwise, everyone may use it, each with their own account. */
export async function shareWithEveryone(conn, org, app) {
  const { revision } = accessOf(conn, await ask(conn, "GET", `${appAt(org, app)}/access`, READ));
  await ask(conn, "PATCH", `${appAt(org, app)}/access`, CHANGE, { body: { audience: { kind: "everyone" }, revision } });
}

const setAccess = async (conn, org, [app], ctx) => {
  const { body, login } = ctx;
  if (!Object.hasOwn(AUDIENCES, body.who ?? "") || !idOf(body.revision)) return fail(400, "invalid_input", "`who` is everyone, groups or creator, and `revision` the one it was read with");
  const groups = Array.isArray(body.groups) ? body.groups.filter(idOf) : [];
  if (body.who === "groups" && !groups.length) return fail(400, "invalid_input", "name at least one group");
  const audience = { kind: AUDIENCES[body.who], ...(body.who === "groups" ? { groups } : {}) };
  await ask(conn, "PATCH", `${appAt(org, app)}/access`, CHANGE, { body: { audience, revision: body.revision } });
  audit(conn.server.name, login, "access_changed", { app });
  return managed(conn, org, [app], ctx);
};

const groupOf = (conn, g) => ({ id: need(conn, idOf(g.id)), name: clean(g.name, NAME_MAX), people: Array.isArray(g.memberIds) ? g.memberIds.filter(idOf) : [], revision: need(conn, idOf(g.revision)) });

/** The address of the one account at the tools server of this host that is no person's (lib/tools-admin.mjs); null elsewhere. */
export const firstAdmin = (tools, server) => (tools && new URL(server.api).origin === tools.origin ? toolsAdminEmail(tools.publicOrigin) : null);

/** The groups, and the people who can be in one. At the tools server of this host its own first administrator is nobody. */
async function groupsOf(conn, org) {
  const body = await ask(conn, "GET", `${org.at}/groups`, READ);
  const nobody = firstAdmin(toolsSettings(conn.env), conn.server);
  const people = listOf(conn, body.members).filter((m) => m.email !== nobody);
  return { groups: listOf(conn, body.groups).map((g) => groupOf(conn, g)), people: people.map((m) => ({ id: need(conn, idOf(m.id)), name: clean(m.name, NAME_MAX) || clean(m.email, NAME_MAX) })) };
}

const saveGroup = async (conn, org, [group], { body, login }) => {
  const name = clean(body.name, NAME_MAX);
  if (!name || !Array.isArray(body.people) || body.people.length > MAX_PEOPLE || !body.people.every(idOf)) return fail(400, "invalid_input", "`name`, and `people`, who is in it");
  const given = { name, description: "", memberIds: body.people };
  const saved = group
    ? await ask(conn, "PATCH", `${org.at}/groups/${seg(group)}`, CHANGE, { body: { ...given, revision: String(body.revision ?? "") } })
    : await ask(conn, "POST", `${org.at}/groups`, CHANGE, { body: given });
  audit(conn.server.name, login, group ? "group_changed" : "group_made");
  return json(groupOf(conn, saved), group ? 200 : 201);
};

const removeGroup = async (conn, org, [group], { login }) => {
  const { revision } = groupOf(conn, await ask(conn, "GET", `${org.at}/groups/${seg(group)}`, READ));
  await ask(conn, "DELETE", `${org.at}/groups/${seg(group)}`, CHANGE, { body: { revision } });
  audit(conn.server.name, login, "group_removed");
  return noContent();
};

// ---- an app: its timers and its webhooks -----------------------------------------------------------

/** What an app declares, or nothing yet: one whose account is not connected cannot be asked (409). */
async function declared(conn, path) {
  const r = await call(conn, "GET", path);
  if (r.status === 409) return [];
  if (!r.ok) refuse(conn, r, READ);
  return listOf(conn, r.body);
}

function scheduleOf(def, runs) {
  const { settings } = def;
  const own = settings ? runs.filter((r) => r.scheduleId === settings.id) : [];
  const last = own.find((r) => r.finishedAt);
  const cron = def.timing?.calendar;
  return {
    name: def.name,
    shared: def.scope === "app",
    on: settings?.enabled === true,
    // One that was never turned on would ask: running unasked is chosen, not fallen into.
    ask: def.scope !== "app" && (!settings || settings.approvalMode === "browser"),
    ...(def.timing?.kind === "cron" ? { cron: clean(cron?.expression, 100), timezone: clean(cron?.timezone, 60) } : { every: Number(def.timing?.milliseconds) || 0 }),
    nextAt: settings?.enabled ? when(settings.nextAt) : null,
    running: !!settings?.activeRun,
    waiting: idOf(own.find((r) => r.status === "awaiting-approval")?.id) ?? null,
    needsAccount: !!(settings?.accountRequired || settings?.reconnectAccount),
    ...(last ? { last: { status: clean(last.status, 32), at: when(last.finishedAt) } } : {}),
  };
}

/**
 * Every webhook of the app at every account it is for, with what was made of it there. One that was replaced or
 * turned off stays until the person says it is gone at the service too, so it is a row of its own.
 */
function webhooksOf(conn, app, defs, sources, made) {
  const service = (slot) => app.requirements?.accounts?.[slot]?.definition?.name;
  const hook = (h) => ({ id: need(conn, idOf(h.id)), status: clean(h.status, 32), failed: typeof h.failure === "string" });
  return sources.flatMap((s) =>
    defs
      .filter((d) => idOf(d.name) && service(d.account) === s.providerName)
      .flatMap((d) => {
        const at = { name: d.name, account: s.account, accountLabel: clean(s.label, NAME_MAX) };
        const hooks = made.filter((h) => h.name === d.name && h.sourceAccount === s.account && h.status !== "stopped");
        const now = hooks.find((h) => h.status !== "disabled");
        const values = isObject(s.config?.[d.name]) ? s.config[d.name] : {};
        const fields = fieldsOf(d.configSchema)?.map((f) => (values[f.name] === undefined ? f : { ...f, value: values[f.name] })) ?? null;
        return [{ ...at, settings: { fields }, ...(now ? hook(now) : {}) }, ...hooks.filter((h) => h.status === "disabled").map((h) => ({ ...at, settings: null, ...hook(h) }))];
      }),
  );
}

/** An app's timers, with how each stands for the person who asks. */
export async function schedulesOf(conn, org, app) {
  const [defs, runs] = await Promise.all([declared(conn, `${appAt(org, app)}/schedules/definitions`), ask(conn, "GET", `${org.at}/scheduled-runs?app=${seg(app)}&limit=${RUNS_READ}`, READ)]);
  return defs.filter((d) => idOf(d.name)).map((d) => scheduleOf(d, listOf(conn, runs)));
}

/** Which of an app's timers may ask this person something: looked at when they are due (src/tools-asks.js). Only the tools server this host runs is answered in the app. */
export async function noteAsks(conn, login, app, schedules) {
  if (isHosted(conn.env, conn.server.url)) await authCall(conn.env, { op: "waits_put", login, integration: conn.server.name, app: app.id, name: app.name, schedules });
}

const managed = async (conn, org, [id], { login }) => {
  const at = appAt(org, id);
  const [app, access, schedules, hooks, sources, made] = await Promise.all([
    ask(conn, "GET", at, READ),
    ask(conn, "GET", `${at}/access`, READ),
    schedulesOf(conn, org, id),
    declared(conn, `${at}/webhook-definitions`),
    ask(conn, "GET", `${at}/webhook-sources`, READ),
    ask(conn, "GET", `${at}/webhooks`, READ),
  ]);
  const canManage = access.canManage === true;
  const groups = canManage ? await groupsOf(conn, org) : null;
  await noteAsks(conn, login, { id, name: clean(app.name, NAME_MAX) || id }, schedules);
  return json({
    id: need(conn, idOf(app.id)),
    name: clean(app.name, NAME_MAX) || id,
    canManage,
    access: accessOf(conn, access),
    ...(groups ? { groups: groups.groups.map(({ id: group, name }) => ({ id: group, name })) } : {}),
    schedules,
    webhooks: webhooksOf(conn, app, hooks, listOf(conn, sources), listOf(conn, made)),
  });
};

/** Whether a schedule is the app's own, for everyone, as the app says: the same name is asked for differently. */
async function sharedSchedule(conn, org, app, name) {
  return (await declared(conn, `${appAt(org, app)}/schedules/definitions`)).find((d) => d.name === name)?.scope === "app";
}

const setSchedule = async (conn, org, [app, name], ctx) => {
  const { body, login } = ctx;
  if (typeof body.on !== "boolean" || !["undefined", "boolean"].includes(typeof body.ask)) return fail(400, "invalid_input", "`on`, and `ask`: whether each run asks first");
  const shared = await sharedSchedule(conn, org, app, name);
  await ask(conn, "PATCH", `${appAt(org, app)}/schedules/${seg(name)}`, CHANGE, { body: { enabled: body.on, ...(shared ? { scope: "app" } : {}), ...(body.ask === undefined ? {} : { approvalMode: body.ask ? "browser" : "automatic" }) } });
  audit(conn.server.name, login, body.on ? "schedule_on" : "schedule_off", { app });
  return managed(conn, org, [app], ctx);
};

const runSchedule = async (conn, org, [app, name], ctx) => {
  const { login } = ctx;
  await ask(conn, "POST", `${appAt(org, app)}/schedules/${seg(name)}/run`, CHANGE);
  audit(conn.server.name, login, "schedule_run", { app });
  return managed(conn, org, [app], ctx);
};

const setWebhook = async (conn, org, [app, name], ctx) => {
  const { body, login } = ctx;
  if (!idOf(body.account) || !isObject(body.values)) return fail(400, "invalid_input", "`account`, and `values`, what the webhook asks for");
  const source = listOf(conn, await ask(conn, "GET", `${appAt(org, app)}/webhook-sources`, READ)).find((s) => s.account === body.account);
  if (!source) return fail(404, "not_found", "that app has no such account");
  await ask(conn, "PUT", `${appAt(org, app)}/webhook-sources/${seg(body.account)}/config`, CHANGE, { body: { config: { ...source.config, [name]: body.values } } });
  audit(conn.server.name, login, "webhook_set", { app });
  return managed(conn, org, [app], ctx);
};

const retryWebhook = async (conn, org, [app, hook], ctx) => {
  const { login } = ctx;
  await ask(conn, "POST", `${appAt(org, app)}/webhooks/${seg(hook)}/reconcile`, CHANGE);
  audit(conn.server.name, login, "webhook_retried", { app });
  return managed(conn, org, [app], ctx);
};

// ---- an app's code ----------------------------------------------------------------------------

async function codeOf(conn, org, app) {
  const at = appAt(org, app);
  const [work, versions, { activeDeployment, activeVersion }] = await Promise.all([
    ask(conn, "GET", `${at}/workspace`, READ),
    ask(conn, "GET", `${at}/deployments`, READ),
    ask(conn, "GET", at, READ),
  ]);
  const text = (f) => (typeof f.content === "string" && f.encoding === undefined ? f.content : null);
  return {
    revision: need(conn, idOf(work.revision?.commit)),
    canEdit: work.canEdit === true,
    files: listOf(conn, work.files).map((f) => ({ path: String(f.path), text: text(f) })),
    versions: listOf(conn, versions).slice(0, MAX_VERSIONS).map((v) => ({ id: need(conn, idOf(v.id)), at: when(v.createdAt), live: v.id === (activeDeployment ?? activeVersion) })),
  };
}

const saveCode = async (conn, org, [app], { body, login }) => {
  const at = appAt(org, app);
  if (!idOf(body.revision) || typeof body.path !== "string" || typeof body.content !== "string") return fail(400, "invalid_input", "`revision`, and the `path` and `content` of the file");
  const work = await ask(conn, "GET", `${at}/workspace`, READ);
  if (work.revision?.commit !== body.revision) return fail(409, "changed_meanwhile", "someone changed this app's code meanwhile: open it again");
  const files = listOf(conn, work.files);
  if (!files.some((f) => f.path === body.path)) return fail(404, "not_found", "that app has no such file");
  const next = files.map((f) => (f.path === body.path ? { path: f.path, content: body.content } : f));
  const saved = await ask(conn, "POST", `${at}/commits`, CHANGE, { body: { expected: body.revision, files: next, message: `Change ${body.path}` } });
  const built = await call(conn, "POST", `${at}/deploy`, { body: { commit: need(conn, idOf(saved.revision?.commit)) } });
  // Why code does not build is said as it is: it names a file and a line of the person's own.
  const broken = built.status === 422 && built.body?._tag === "VersionBuildFailed";
  if (!broken && !built.ok) refuse(conn, built, CHANGE);
  audit(conn.server.name, login, broken ? "code_not_built" : "code_live", { app });
  return json({ live: !broken, ...(broken ? { problem: String(built.body.message ?? "").slice(0, PROBLEM_MAX) } : {}), code: await codeOf(conn, org, app) });
};

const useVersion = async (conn, org, [app, version], { login }) => {
  const { activeDeployment } = await ask(conn, "GET", appAt(org, app), READ);
  await ask(conn, "POST", `${appAt(org, app)}/activate`, CHANGE, { body: { deployment: version, expectedDeployment: activeDeployment ?? null } });
  audit(conn.server.name, login, "version_changed", { app });
  return json(await codeOf(conn, org, app));
};

// ---- what was done ----------------------------------------------------------------------------

function callOf(c) {
  const at = when(c.startedAt);
  if (!idOf(c.id) || !at) return null;
  return {
    id: c.id,
    at,
    app: clean(c.app?.name, NAME_MAX),
    tool: clean(c.tool, 200),
    who: clean(c.member?.name, NAME_MAX),
    status: clean(c.status, 32),
  };
}

const activity = async (conn, org, _args, { url }) => {
  const q = new URLSearchParams({ range: "30d", limit: String(CALLS_PER_PAGE) });
  const { app, status, cursor } = Object.fromEntries(url.searchParams);
  if (idOf(app)) q.set("app", app);
  if (CALL_STATUSES.includes(status)) q.set("status", status);
  if (idOf(cursor)) q.set("cursor", cursor);
  const page = await ask(conn, "GET", `${org.at}/tool-calls?${q}`, READ);
  return json({ calls: listOf(conn, page.items).flatMap((c) => callOf(c) ?? []), next: idOf(page.next) });
};

/** `[method, path, handler, the most a body may be]`, beside the routes of src/integrations.js. */
export const MANAGE_ROUTES = [
  ["GET", /^\/apps\/([^/]+)$/, managed],
  ["POST", /^\/apps\/([^/]+)\/access$/, setAccess],
  ["POST", /^\/apps\/([^/]+)\/schedules\/([^/]+)$/, setSchedule],
  ["POST", /^\/apps\/([^/]+)\/schedules\/([^/]+)\/run$/, runSchedule],
  ["POST", /^\/apps\/([^/]+)\/webhooks\/([^/]+)\/settings$/, setWebhook],
  ["POST", /^\/apps\/([^/]+)\/webhooks\/([^/]+)\/retry$/, retryWebhook],
  ["GET", /^\/apps\/([^/]+)\/code$/, async (conn, org, [app]) => json(await codeOf(conn, org, app))],
  ["POST", /^\/apps\/([^/]+)\/code$/, saveCode, CODE_MAX_BYTES],
  ["POST", /^\/apps\/([^/]+)\/versions\/([^/]+)$/, useVersion],
  ["GET", /^\/activity$/, activity],
  ["GET", /^\/groups$/, async (conn, org) => json(await groupsOf(conn, org))],
  ["POST", /^\/groups$/, saveGroup],
  ["POST", /^\/groups\/([^/]+)$/, saveGroup],
  ["DELETE", /^\/groups\/([^/]+)$/, removeGroup],
];
