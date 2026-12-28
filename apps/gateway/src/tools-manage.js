// What a signed-in person manages at the tools server this host runs that it takes from a session of theirs alone
// (src/tools-session.js), never from a token. The rest of managing is in src/integrations-manage.js.
//
//   GET    /tools/agents                 {limited, apps: [{id, name, on, ready}], others: [{id, name}]}: the apps the
//                                        person's agents have. `ready` false: it still needs an account of the person's.
//                                        `others`: what else signed in there by itself
//   POST   /tools/agents {apps}          the ids they are held to, or null for every app, those added later too. 204. Going
//                                        from one to the other holds once the agents' connection is made again
//   DELETE /tools/agents/:id             ends the sign-in of one of `others`. 204
//   GET    /tools/webhooks/:app/:id      {step: "set", instructions, address, secret?, fields, revision}, {step: "remove", address} or {step: "done"}
//   POST   /tools/webhooks/:app/:id {values, secret?, revision}   it was made at the service: {step: "done"}
//   DELETE /tools/webhooks/:app/:id      it is no longer listened to. 204
//   POST   /tools/webhooks/:app/:id/removed   and it was removed at the service: {step: "done"}
//
// HOLDING AGENTS TO SOME APPS. The server keeps such a list under a name (AGENTS_LIST) and checks every call against
// it, so a change to a list holds from the next call. An app is in it with the person's own accounts, as it names them.

import { clean, fieldsOf, isObject } from "./fields.js";
import { noContent } from "./integration-call.js";
import { AGENTS_LIST, ID_RE, ToolsFailure, agentsList, fail, json } from "./tools-session.js";

const LIST_NAME = "Agents";
const MAX_APPS = 200;
const INSTRUCTIONS_MAX = 8000;

/** The body of an answer that is one; any other is this server's failure to say. */
function took(r, what) {
  if (!r.ok) throw new ToolsFailure(`did not ${what} (${r.status})`);
  return r.data;
}

// ---- the agents ---------------------------------------------------------------------------

/** The person's apps, each with what an agent would run it as; null when it still needs an account of theirs. */
function appsOf(inventory, own) {
  const { apps, links = [], accounts = [] } = inventory ?? {};
  if (!Array.isArray(apps)) throw new ToolsFailure("did not list the person's apps");
  const provider = new Map(accounts.map((a) => [a.id, a.provider]));
  return apps
    .filter((a) => a.activeVersion !== null && a.copiedFrom?.reference !== own)
    .map((a) => {
      const theirs = Object.values(a.requirements?.accounts ?? {}).filter((d) => d?.scope === "user");
      const mine = links.filter((l) => l.app === a.id).map((l) => l.account);
      const met = theirs.every((d) => mine.some((id) => provider.get(id) === d.provider));
      return { id: a.id, name: clean(a.name, 80) || a.id, runsAs: !theirs.length ? [{ kind: "app" }] : met ? mine.map((id) => ({ kind: "account", id })) : null };
    });
}

const agentsPage = async (session, s) => {
  const at = `/api/organizations/${session.organization}`;
  const [list, inventory, signedIn] = await Promise.all([agentsList(session), session.call(`${at}/inventory`), session.call(`${at}/mcp-agents`)]);
  const apps = appsOf(took(inventory, "list the apps"), `${s.origin}/openapi.json`);
  const held = new Map((list?.policy?.apps ?? []).map((a) => [a.app, a.runsAs]));
  // An app whose account changed since is not on: the server would refuse the agents there, and says so nowhere else.
  const has = (a) => !!a.runsAs && a.runsAs.every((t) => held.get(a.id)?.some((h) => h.kind === t.kind && h.id === t.id));
  const host = new URL(s.publicOrigin).host;
  return {
    limited: !!list,
    apps: apps.map((a) => ({ id: a.id, name: a.name, on: list ? has(a) : true, ready: !!a.runsAs })),
    // This gateway's own two sign-ins are named after it (their client documents: src/connect.js) and are ended in Settings.
    others: took(signedIn, "list who signed in")
      .filter((x) => ID_RE.test(x?.id ?? "") && !String(x.name).endsWith(` on ${host}`))
      .map((x) => ({ id: x.id, name: clean(x.name, 80) })),
  };
};

async function holdAgents(session, s, wanted) {
  const at = `/api/organizations/${session.organization}`;
  const list = await agentsList(session);
  if (wanted === null) {
    if (list) took(await session.call(`${at}/mcp-connections/${encodeURIComponent(list.id)}/revoke`, { body: {} }), "end the list");
    return noContent();
  }
  const apps = appsOf(took(await session.call(`${at}/inventory`), "list the apps"), `${s.origin}/openapi.json`);
  const chosen = wanted.map((id) => apps.find((a) => a.id === id));
  if (chosen.some((a) => !a?.runsAs)) return fail(400, "invalid_input", "one of those apps is not yours yet, or still needs an account");
  const policy = { name: LIST_NAME, apps: chosen.map((a) => ({ app: a.id, runsAs: a.runsAs, tools: { kind: "all" } })) };
  if (list) took(await session.call(`${at}/mcp-connections/${encodeURIComponent(list.id)}`, { method: "PUT", body: policy }), "change the list");
  else took(await session.call(`${at}/mcp-connections`, { body: { id: AGENTS_LIST + crypto.randomUUID(), ...policy } }), "make the list");
  return noContent();
}

// ---- a webhook that is made by hand -----------------------------------------------------------

/** What is left to do at the service for a webhook, in the app's words. */
function setupOf(view) {
  const step = { configure: "set", remove: "remove", done: "done" }[view?.step];
  if (!step) throw new ToolsFailure("asked something about a webhook that this server cannot show");
  if (step === "done") return { step };
  const address = String(view.subscription?.callbackUrl ?? "");
  if (step === "remove") return { step, address };
  const fields = fieldsOf(view.stateSchema);
  if (!fields) throw new ToolsFailure("asked for something about a webhook that this server cannot show");
  const own = view.signingSecret?.source === "executor";
  return { step, instructions: String(view.instructions ?? "").slice(0, INSTRUCTIONS_MAX), address, revision: view.revision, fields, ...(own ? { secret: String(view.signingSecret.value) } : { asksSecret: true }) };
}

const GONE = Object.freeze([401, 403, 404]);
const webhookAt = (session, [app, id]) => `/api/organizations/${session.organization}/webhook-setup/${app}/${id}`;

/** Why a change of a webhook was not taken, or null when it was. One that is not there any more needs no change. */
function refusedChange(r) {
  if (r.status === 400 || r.status === 422) return fail(400, "invalid_input", "that was not accepted: look at it again");
  if (r.status === 409) return fail(409, "changed_meanwhile", "this changed meanwhile: open it again");
  if (!GONE.includes(r.status)) took(r, "take the change of a webhook");
  return null;
}

async function webhookSetup(session, args) {
  const view = await session.call(webhookAt(session, args));
  if (GONE.includes(view.status)) return fail(404, "not_found", "no such webhook of yours");
  return json(setupOf(took(view, "say how a webhook is set up")));
}

async function finishWebhook(session, args, body) {
  if (!isObject(body.values) || typeof body.revision !== "string" || !["undefined", "string"].includes(typeof body.secret)) return fail(400, "invalid_input", "`values`, `revision`, and the service's `secret` where it gives one");
  const given = { revision: body.revision, state: body.values, ...(body.secret ? { secret: body.secret } : {}) };
  return refusedChange(await session.call(webhookAt(session, args), { body: given })) ?? webhookSetup(session, args);
}

const stopWebhook = async (session, args) => refusedChange(await session.call(webhookAt(session, args), { method: "DELETE" })) ?? noContent();

const webhookRemoved = async (session, args) => refusedChange(await session.call(`${webhookAt(session, args)}/confirm-removal`, { body: {} })) ?? webhookSetup(session, args);

async function endSignIn(session, id) {
  took(await session.call(`/api/organizations/${session.organization}/mcp-agents/${id}/revoke`, { body: {} }), "end that sign-in");
  return noContent();
}

const setAgents = (session, s, { apps }) =>
  apps === null || (Array.isArray(apps) && apps.length <= MAX_APPS && new Set(apps).size === apps.length && apps.every((x) => ID_RE.test(x)))
    ? holdAgents(session, s, apps)
    : fail(400, "invalid_input", "`apps` is the ids the agents are held to, or null for every app");

/** Under `/tools`, beside those of src/tools-person.js: `[method, path, handler({session, s, args, body})]`. */
export const MANAGE_ROUTES = [
  ["GET", /^\/agents$/, async ({ session, s }) => json(await agentsPage(session, s))],
  ["POST", /^\/agents$/, ({ session, s, body }) => setAgents(session, s, body)],
  ["DELETE", /^\/agents\/([^/]+)$/, ({ session, args }) => endSignIn(session, args[0])],
  ["GET", /^\/webhooks\/([^/]+)\/([^/]+)$/, ({ session, args }) => webhookSetup(session, args)],
  ["POST", /^\/webhooks\/([^/]+)\/([^/]+)$/, ({ session, args, body }) => finishWebhook(session, args, body)],
  ["DELETE", /^\/webhooks\/([^/]+)\/([^/]+)$/, ({ session, args }) => stopWebhook(session, args)],
  ["POST", /^\/webhooks\/([^/]+)\/([^/]+)\/removed$/, ({ session, args }) => webhookRemoved(session, args)],
];
