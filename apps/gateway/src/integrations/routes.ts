// The integrations: outside systems a person uses from HQ with their own account there (`integrations[]` of the fleet
// file; docs/integrations.md). One client for all of them: an integration is anything that answers the calls that page
// lists, and no name of one is written here.
//
//   GET    /integrations/:name                                  {organization, canManage, manages, managers?, apps: [App]}
//   GET    /integrations/:name/catalog[?search=]                {entries: [Entry]}: what can be added
//   POST   /integrations/:name/apps {entry, name, workspace?}   adds one from the catalog. 201 App
//   DELETE /integrations/:name/apps/:app                        removes one, with the accounts only it used. 204
//   POST   /integrations/:name/apps/:app/accounts/:requirement  begins connecting an account: 201 Connection
//   GET    /integrations/:name/connections/:id                  Connection
//   POST   /integrations/:name/connections/:id/fields           {method, fields}: the account is saved: Connection
//   POST   /integrations/:name/connections/:id/sign-in          {method}: {id, status, url}, the service's own sign-in page;
//                                                               or completed at once, with no page to go to
//   POST   /integrations/:name/connections/:id/client           {method, clientId, clientSecret}: the team's own OAuth app at
//                                                               that service, which its managers save once. Connection
//   POST   /integrations/:name/connections/:id/app              {method, owner}: the same, made with a button: {to, manifest}
//   POST   /integrations/:name/connections/:id/app/made         {code, state}: that app is saved. 204
//   POST   /integrations/:name/connections/:id/app/installed    it was given its repositories. 204
//   DELETE /integrations/:name/accounts/:account                removes an account. 204
//   GET    /integrations/:name/workflows                        {workflows: [Workflow], unread}
//   GET    /integrations/:name/runs                             {runs: [Run], unread}: newest first
//   POST   /integrations/:name/apps/:app/runs/:run/stop         Run
//   POST   /w/:ws/integrations/:name/runs                       {app, workflow, input?, channel, threadId?}, with an
//                                                               `Idempotency-Key`: starts a run and says so in the channel
//                                                               (or thread), as the person. 201 {run, posted, message?}
//
// Only an integration that is managed from here (`manages`: the tools server this host runs, or one declared with
// `manage: true`) takes these:
//
//   POST   /integrations/:name/servers {name, url}              adds the MCP server at `url`, when people sign in to it or it
//                                                               asks for nothing. 201 App; 400 `needs_token` when it wants one
//   GET    /integrations/:name/schedules                        {schedules: [{app, appName, ...Schedule}], unread, canManage}
//   GET    /integrations/:name/apps/:app                        Managed: who may use it, its timers, its webhooks
//   POST   /integrations/:name/apps/:app/access                 {who, groups?, revision}: Managed
//   POST   /integrations/:name/apps/:app/schedules/:schedule    {on, ask?}: Managed
//   POST   /integrations/:name/apps/:app/schedules/:schedule/run           Managed: once, now
//   POST   /integrations/:name/apps/:app/webhooks/:webhook/settings        {account, values}: Managed
//   POST   /integrations/:name/apps/:app/webhooks/:webhook/retry           Managed: `:webhook` is its id here
//   GET    /integrations/:name/apps/:app/code                   Code
//   POST   /integrations/:name/apps/:app/code                   {revision, path, content}: {live, problem?, code: Code}
//   POST   /integrations/:name/apps/:app/versions/:version      Code: that version is in use again
//   GET    /integrations/:name/activity[?app&status&cursor]     {calls: [Call], next}
//   GET    /integrations/:name/groups                           {groups: [Group], people: [{id, name}]}
//   POST   /integrations/:name/groups[/:group]                  {name, people, revision?}: Group
//   DELETE /integrations/:name/groups/:group                    204
//
// What each answer is made of is said in the file that makes it.
//
// NOTHING IS KEPT HERE. The organization, the apps, a connection's progress and a run's state are read from the integration
// each time; the one thing stored is the person's connection to it (src/connect). So there is no copy to disagree with, and
// no state here to move.
//
// WHOSE CREDENTIAL, AND WHERE IT MAY GO. The person's own OAuth access token (refreshed in src/connect, never handed out):
// the pod broker does not list it and no pod holds it. It is put in one `Authorization` header and dropped; it is not in an
// answer, a log line or an error. The ONLY address it goes to is the declared `api`, never a URL a request or an answer
// carries.
import { isObject } from "@clankerlabs/common/core/values";
import { authStore } from "../auth/client.ts";
import { isPerson, type Principal, requirePerson } from "../auth/principal.ts";
import { podSettings } from "../auth/settings.ts";
import { askBoardAs } from "../board/call.ts";
import { integrationConnection } from "../connect/records.ts";
import type { Env } from "../shared/env.ts";
import { boundedBody } from "../shared/body.ts";
import { canonicalPath, errorAnswer, fail, json } from "../shared/http.ts";
import { type JsonObject, parseJson } from "../shared/json.ts";
import { isHosted, managersOf } from "../tools/settings.ts";
import { groupsOf, removeGroup, saveGroup } from "./access.ts";
import {
  connectAccount,
  finishClient,
  finishInstall,
  makeClient,
  removeAccount,
  showConnection,
  startSignIn,
  submitClient,
  submitFields,
} from "./accounts.ts";
import { activity } from "./activity.ts";
import { appsOf, byAppAndName, fromEachApp } from "./apps.ts";
import {
  type Asked,
  audit,
  connectHint,
  ID_RE,
  IntegrationError,
  organizationOf,
} from "./call.ts";
import { addApp, addServer, catalog, removeApp } from "./catalog.ts";
import { CODE_MAX_BYTES, readCode, saveCode, useVersion } from "./code.ts";
import {
  changeAccess,
  changeSchedule,
  changeWebhook,
  managedApp,
  restartWebhook,
  startSchedule,
} from "./managed.ts";
import {
  listRuns,
  listWorkflows,
  runAsked,
  startRun,
  stopRun,
} from "./runs.ts";
import { noteAsks, schedulesOf } from "./schedules.ts";

const REQUEST_MAX_BYTES = 20 * 1024;

async function overview(asked: Asked): Promise<Response> {
  const { env, manages, organization, server } = asked;
  return json({
    organization: { id: organization.id, name: organization.name },
    canManage: organization.canManage,
    manages,
    // The logins who may add apps, of the tools server beside this gateway.
    ...(isHosted(env, server.url) ? { managers: managersOf(env) } : {}),
    apps: await appsOf(asked, organization),
  });
}

async function listSchedules(asked: Asked): Promise<Response> {
  const { found, unread } = await fromEachApp(asked, async (app) => {
    const schedules = await schedulesOf(asked, asked.organization, app.id);
    await noteAsks(asked, app, schedules);
    return schedules.map((s) => ({ app: app.id, appName: app.name, ...s }));
  });
  return json({
    schedules: found.sort(byAppAndName),
    unread,
    canManage: asked.organization.canManage,
  });
}

/** What answers a route; it is given the ids of its path in their order. */
type Handler = (asked: Asked, ...ids: string[]) => Promise<Response>;
interface Route {
  readonly method: "GET" | "POST" | "DELETE";
  /** The segments under `/integrations/:name`; `:` stands for an id. */
  readonly path: string;
  readonly handle: Handler;
  /** Taken only by an integration that is managed from here. */
  readonly managed?: true;
  readonly maxBytes?: number;
}

const ROUTES: readonly Route[] = [
  { method: "GET", path: "", handle: overview },
  { method: "GET", path: "catalog", handle: catalog },
  { method: "POST", path: "apps", handle: addApp },
  { method: "DELETE", path: "apps/:", handle: removeApp },
  { method: "POST", path: "apps/:/accounts/:", handle: connectAccount },
  { method: "GET", path: "connections/:", handle: showConnection },
  { method: "POST", path: "connections/:/fields", handle: submitFields },
  { method: "POST", path: "connections/:/sign-in", handle: startSignIn },
  { method: "POST", path: "connections/:/client", handle: submitClient },
  { method: "POST", path: "connections/:/app", handle: makeClient },
  { method: "POST", path: "connections/:/app/made", handle: finishClient },
  {
    method: "POST",
    path: "connections/:/app/installed",
    handle: finishInstall,
  },
  { method: "DELETE", path: "accounts/:", handle: removeAccount },
  { method: "GET", path: "workflows", handle: listWorkflows },
  { method: "GET", path: "runs", handle: listRuns },
  { method: "POST", path: "apps/:/runs/:/stop", handle: stopRun },
  { method: "POST", path: "servers", handle: addServer, managed: true },
  { method: "GET", path: "schedules", handle: listSchedules, managed: true },
  { method: "GET", path: "apps/:", handle: managedApp, managed: true },
  {
    method: "POST",
    path: "apps/:/access",
    handle: changeAccess,
    managed: true,
  },
  {
    method: "POST",
    path: "apps/:/schedules/:",
    handle: changeSchedule,
    managed: true,
  },
  {
    method: "POST",
    path: "apps/:/schedules/:/run",
    handle: startSchedule,
    managed: true,
  },
  {
    method: "POST",
    path: "apps/:/webhooks/:/settings",
    handle: changeWebhook,
    managed: true,
  },
  {
    method: "POST",
    path: "apps/:/webhooks/:/retry",
    handle: restartWebhook,
    managed: true,
  },
  { method: "GET", path: "apps/:/code", handle: readCode, managed: true },
  {
    method: "POST",
    path: "apps/:/code",
    handle: saveCode,
    managed: true,
    maxBytes: CODE_MAX_BYTES,
  },
  {
    method: "POST",
    path: "apps/:/versions/:",
    handle: useVersion,
    managed: true,
  },
  { method: "GET", path: "activity", handle: activity, managed: true },
  {
    method: "GET",
    path: "groups",
    handle: async (asked) => json(await groupsOf(asked)),
    managed: true,
  },
  {
    method: "POST",
    path: "groups",
    handle: (asked) => saveGroup(asked),
    managed: true,
  },
  { method: "POST", path: "groups/:", handle: saveGroup, managed: true },
  { method: "DELETE", path: "groups/:", handle: removeGroup, managed: true },
];

/** The ids of a path a pattern matches, decoded; null when it does not match, or one of them is no id. */
function idsAt(pattern: string, segments: readonly string[]): string[] | null {
  const expected = pattern ? pattern.split("/") : [];
  if (expected.length !== segments.length) return null;
  const ids: string[] = [];
  for (const [i, segment] of segments.entries()) {
    if (expected[i] !== ":") {
      if (expected[i] !== segment) return null;
      continue;
    }
    if (!ID_RE.test(segment)) return null;
    ids.push(segment);
  }
  return ids;
}

function decodedSegments(path: string): string[] | null {
  try {
    return path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
}

async function readBody(
  request: Request,
  maxBytes: number,
): Promise<JsonObject | Response> {
  if (request.method !== "POST") return {};
  const bounded = await boundedBody(request, maxBytes);
  if (!bounded) return fail(413, "too_large", "the request is too large");
  const text = await bounded.text();
  if (!text) return {};
  const body = parseJson(text);
  return isObject(body)
    ? body
    : fail(400, "bad_json", "the body must be a JSON object");
}

/** All a handler works with, for a person who has a connection. Throws why there is none. */
async function askedOf(
  env: Env,
  person: Principal,
  name: string,
  url: URL,
  body: JsonObject,
  { managed = false } = {},
): Promise<Asked> {
  const connection = await integrationConnection(env, person.login, name);
  switch (connection.state) {
    case "ok": {
      const { server, token } = connection;
      const manages = server.manage === true;
      if (managed && !manages)
        throw new IntegrationError(
          404,
          "not_managed_here",
          `${server.label} is managed on its own pages`,
        );
      return {
        env,
        person,
        server,
        token,
        manages,
        organization: await organizationOf(connection),
        url,
        body,
      };
    }
    case "off":
      throw new IntegrationError(
        503,
        "not_configured",
        "connected services are not configured on this server",
      );
    case "unknown":
      throw new IntegrationError(
        404,
        "unknown_server",
        "this server has no such integration",
      );
    case "expired":
      throw new IntegrationError(
        409,
        "not_connected",
        `the connection to ${connection.server.label} ran out: connect it again`,
        { reason: "expired", connect: connectHint(connection.server) },
      );
    case "not_connected":
      throw new IntegrationError(
        409,
        "not_connected",
        `connect ${connection.server.label} first`,
        { connect: connectHint(connection.server) },
      );
  }
}

/** Answers what `work` refuses. */
async function answered(
  env: Env,
  name: string,
  { login }: Principal,
  work: () => Promise<Response>,
): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    if (!(e instanceof IntegrationError))
      return errorAnswer(`integration ${name}`, e);
    audit(name, login, `refused:${e.code}`);
    // Access not granted: the integration no longer honours this person's connection, so it is cleared and Settings reads
    // "Not connected". (Its credential goes to the outbox, which the store's own alarm works off.)
    if (e.code === "access_required") {
      const { connections } = authStore(env);
      await connections.end(login, name, "access_refused");
      await connections.refused(login, name);
    }
    const { retry_after_s } = e.extra;
    return fail(
      e.status,
      e.code,
      e.message,
      e.extra,
      retry_after_s === undefined
        ? {}
        : { "retry-after": String(retry_after_s) },
    );
  }
}

const PERSON_ONLY = "only a person's own token uses an integration";

/** Answers `/integrations/:name...`, or null for any other path. */
export async function integrationRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const [, name, rest = ""] =
    /^\/integrations\/([^/]+)(\/.*)?$/.exec(canonicalPath(url.pathname)) ?? [];
  if (!name) return null;
  let person: Principal;
  try {
    person = await requirePerson(env, request, url, PERSON_ONLY);
  } catch (e) {
    return errorAnswer("integrations", e);
  }
  return answered(env, name, person, async () => {
    const segments = decodedSegments(rest);
    const here = ROUTES.flatMap((route) => {
      const ids = segments && idsAt(route.path, segments);
      return ids ? [{ route, ids }] : [];
    });
    if (!here.length) return fail(404, "not_found", "not found");
    const found = here.find(({ route }) => route.method === request.method);
    if (!found)
      return fail(
        405,
        "method_not_allowed",
        `this takes ${here.map(({ route }) => route.method).join(" or ")}`,
      );
    const { route, ids } = found;
    const body = await readBody(request, route.maxBytes ?? REQUEST_MAX_BYTES);
    if (body instanceof Response) return body;
    return route.handle(
      await askedOf(env, person, name, url, body, route),
      ...ids,
    );
  });
}

/** `POST /w/:ws/integrations/:name/runs`: starts a run and announces it on the workspace's board, both as the person. */
export async function runRoute(
  env: Env,
  request: Request,
  url: URL,
  {
    name,
    workspace,
    principal,
  }: { name: string; workspace: string; principal: Principal | null },
): Promise<Response> {
  if (!principal) return fail(401, "unauthorized", "sign in first");
  if (!isPerson(principal)) return fail(403, "person_only", PERSON_ONLY);
  if (request.method !== "POST")
    return fail(405, "method_not_allowed", "a run starts with POST");
  const body = await readBody(request, REQUEST_MAX_BYTES);
  if (body instanceof Response) return body;
  const wanted = runAsked(body, request.headers.get("idempotency-key"));
  if (wanted instanceof Response) return wanted;
  const board = askBoardAs(
    env,
    { login: principal.login, label: null },
    workspace,
  );
  if (!board)
    return fail(
      501,
      "board_unavailable",
      "this server runs no boards to announce a run on",
    );
  return answered(env, name, principal, async () =>
    startRun(
      await askedOf(env, principal, name, url, body),
      wanted,
      board,
      podSettings(env).appOrigin,
    ),
  );
}
