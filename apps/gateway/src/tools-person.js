// What a signed-in person does at the tools server this host runs (src/tools.js) WITHOUT seeing a page of it:
//
//   an approval      an agent's call that waits for the person: read and answered in the app.
//   a sign-in's end  the service an account is at sends the browser back to `GET /tools/callback`.
//
//   GET  /tools/callback?<the service's answer>      public: the browser goes on to the app, `/account/return?...`
//   GET  /tools/open/mcp/approve/:id?sessionId&grantId, GET /tools/open/org/:org/connections/:id
//                                                    public: the two pages of the server that people are handed a
//                                                    link to. Its route sends them here, and they go on to the app
//   POST /tools/callback {query}                     {ended: "connected" | "cancelled" | "failed", integration, connection}
//   GET  /tools/approvals/:id?sessionId&grantId      {status: "pending", ...} | {status: "answered" | "unavailable"}
//   POST /tools/approvals/:id?sessionId&grantId      {action, content?, remember?}: {status}
//   GET  /tools/waiting                              the scheduled runs that wait for the person (src/tools-waiting.js)
//   GET, POST /tools/runs/:run                       the same, for a scheduled run that asks first
//   /tools/agents..., /tools/webhooks/...            src/tools-manage.js
//
// Each is one call in a session of the person's own there (src/tools-session.js, which says why).

import { AuthError, authCall, authenticate, podSettings } from "./auth.js";
import { integrationAt } from "./connect.js";
import { clean, fieldsOf, isObject } from "./fields.js";
import { ID_RE, ToolsFailure, asPerson, fail, json } from "./tools-session.js";
import { MANAGE_ROUTES } from "./tools-manage.js";
import { toolsSettings } from "./tools.js";
import { waitingFor } from "./tools-waiting.js";

const MAX_QUERY = 8 * 1024;
const ACTIONS = Object.freeze(["accept", "decline"]);

// ---- approvals ----------------------------------------------------------------------------

/** What waits for the person, as the app shows it: all of what the call was given, and every field that is asked. */
function approvalOf(view) {
  if (view?.status === "answered" || view?.status === "unavailable") return { status: view.status };
  const { request } = view ?? {};
  const asked = request?.elicitation;
  const fields = fieldsOf(asked?.requestedSchema);
  if (view?.status !== "pending" || !isObject(asked) || !fields) return null;
  const approval = request.status === "approval-required";
  const { persist, ...terms } = isObject(asked._meta) ? asked._meta : {};
  return {
    status: "pending",
    approval,
    app: clean(view.appName, 80),
    tool: clean(approval ? request.invocation?.tool : request.tool?.tool, 200),
    ...(approval ? { input: request.invocation?.input ?? null } : { message: String(asked.message ?? "") }),
    // Whatever else the server says the person agrees to. It is shown as it is, so nothing is agreed to unseen.
    ...(Object.keys(terms).length ? { terms } : {}),
    fields,
    remember: Array.isArray(persist) ? persist.filter((x) => typeof x === "string" && x.length <= 64) : [],
  };
}

/** Where a scheduled run of the person's own waits there. */
const runAt = (session, [id]) => `/api/organizations/${session.organization}/scheduled-runs/${id}/approval`;

/** Where an agent's request waits: it is named with the session and the grant it came with. Null when it is not. */
function agentAt([id], query) {
  const from = ["sessionId", "grantId"].map((k) => [k, query.get(k) ?? ""]);
  return from.every(([, v]) => ID_RE.test(v)) ? `/api/mcp/approvals/${id}?${new URLSearchParams(from)}` : null;
}

/** Reads what waits at `path`, or gives it the person's `response`. */
async function approval(session, path, response) {
  const r = await session.call(path, response && { body: { response } });
  if (response) console.log(JSON.stringify({ tools: "approval", login: session.login, outcome: r.ok ? response.action : `refused:${r.status}` }));
  if (r.status === 400 || r.status === 422) return fail(400, "invalid_input", "that answer was not accepted: look at the fields again");
  // Not a request of theirs, or none any more: the server says no more than that, and neither does this.
  if ([401, 403, 404].includes(r.status)) return json({ status: "unavailable" });
  if (!r.ok) throw new ToolsFailure(`did not answer about the approval (${r.status})`);
  const shaped = response ? (["answered", "unavailable"].includes(r.data?.status) ? { status: r.data.status } : null) : approvalOf(r.data);
  if (!shaped) throw new ToolsFailure("asked something this server cannot show");
  return json(shaped);
}

function answerTo(session, path, b) {
  if (!ACTIONS.includes(b.action) || (b.content !== undefined && !isObject(b.content)) || !["undefined", "string"].includes(typeof b.remember)) return fail(400, "bad_answer", "`action` is accept or decline, `content` the fields that were asked");
  return approval(session, path, b.action === "decline" ? { action: "decline" } : { action: "accept", content: b.content ?? {}, ...(b.remember ? { _meta: { persist: b.remember } } : {}) });
}

// ---- the end of a sign-in at a service ------------------------------------------------------

/**
 * The service's answer, taken there for the person who came back with it: the server holds whose sign-in it was, so
 * someone else's link connects nothing. `ended`: connected, cancelled (the person said no there) or failed. After the last
 * two the same connection can be tried again.
 */
async function finishSignIn({ session, s, body: { query }, integration }) {
  if (typeof query !== "string" || query.length > MAX_QUERY) return fail(400, "bad_callback", "`query` is what the service sent the browser back with");
  const callbackUrl = `${s.toolsCallback}?${query}`;
  const of = await session.call("/api/oauth/callback/resolve", { body: { callbackUrl } });
  if (!of.ok || !ID_RE.test(of.data?.connection ?? "") || !ID_RE.test(of.data?.organizationSlug ?? "")) return fail(410, "sign_in_over", "that sign-in is over: start again");
  const { connection, organizationSlug } = of.data;
  const done = await session.call(`/api/organizations/${organizationSlug}/connections/${connection}/oauth/complete`, { body: { callbackUrl } });
  const ended = done.ok ? "connected" : new URLSearchParams(query).get("error") === "access_denied" ? "cancelled" : "failed";
  console.log(JSON.stringify({ tools: "account", login: session.login, outcome: done.ok || ended === "cancelled" ? ended : `refused:${done.status}` }));
  return json({ ended, integration, connection });
}

// ---- the routes ---------------------------------------------------------------------------

/** Does `then` with where an agent's request waits, when the link is one of those. */
function atAgents(args, query, then) {
  const path = agentAt(args, query);
  return path ? then(path) : fail(404, "not_found", "that is not a request of an agent's");
}

/** Under `/tools`: `[method, path, handler({session, s, args, body, query, integration})]`, each in a session of the person's own. */
const ROUTES = [
  ["POST", /^\/callback$/, finishSignIn],
  ["GET", /^\/approvals\/([^/]+)$/, ({ session, args, query }) => atAgents(args, query, (path) => approval(session, path))],
  ["POST", /^\/approvals\/([^/]+)$/, ({ session, args, query, body }) => atAgents(args, query, (path) => answerTo(session, path, body))],
  ["GET", /^\/runs\/([^/]+)$/, ({ session, args }) => approval(session, runAt(session, args))],
  ["POST", /^\/runs\/([^/]+)$/, ({ session, args, body }) => answerTo(session, runAt(session, args), body)],
  ...MANAGE_ROUTES,
];

/** What answers `method path`: {handle, args}, or null when nothing here does. */
function routeOf(method, path) {
  for (const [on, re, handle] of ROUTES) {
    const args = on === method ? re.exec(path)?.slice(1) : null;
    if (args?.every((x) => ID_RE.test(x))) return { handle, args };
  }
  return null;
}

/** Handles /tools/*. A Response, or null when the path is not one. */
export async function toolsPersonRoutes(env, request, url) {
  if (!url.pathname.startsWith("/tools/")) return null;
  const s = toolsSettings(env);
  if (!s) return fail(404, "not_found", "this host runs no tools server");
  const path = url.pathname.slice("/tools".length);
  const { appOrigin } = podSettings(env);
  // The name this server is listed under as an integration, which the app's addresses carry.
  const integration = integrationAt(env, s.origin);
  const onward = (to) => new Response(null, { status: 302, headers: { location: appOrigin + to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  if (request.method === "GET") {
    if (path === "/callback") return onward(`/account/return${url.search.length <= MAX_QUERY ? url.search : ""}`);
    const approve = /^\/open\/mcp\/approve\/([^/]+)$/.exec(path);
    if (approve && ID_RE.test(approve[1])) return onward(`/approve/${approve[1]}${url.search}`);
    const connection = /^\/open\/org\/[^/]+\/connections\/([^/]+)$/.exec(path);
    if (connection && ID_RE.test(connection[1])) return onward(integration ? `/account/${integration}/${connection[1]}` : "/you/connectors");
  }
  const waiting = request.method === "GET" && path === "/waiting";
  const route = waiting ? null : routeOf(request.method, path);
  if (!route && !waiting) return fail(404, "not_found", "not found");
  let p;
  try {
    p = await authenticate(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    throw e;
  }
  if (!p) return fail(401, "unauthorized", "sign in first");
  if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token does this: an agent's never answers for its person");
  // Asked often and mostly empty: only somebody with such a schedule is looked up there, over their own connection.
  if (waiting) return json({ waiting: await waitingFor(env, p.login, await authCall(env, { op: "waits_of", login: p.login })) });
  try {
    const body = (request.method === "POST" ? await request.json().catch(() => null) : null) ?? {};
    return await asPerson(env, s, p, (session) => route.handle({ session, s, args: route.args, body, query: url.searchParams, integration }));
  } catch (e) {
    if (!(e instanceof ToolsFailure)) throw e;
    console.error(JSON.stringify({ tools: "failed", login: p.login, error: e.message }));
    return fail(502, "upstream_unavailable", "the tools server did not answer as it should");
  }
}
