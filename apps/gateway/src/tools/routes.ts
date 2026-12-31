// What a signed-in person does at the tools server this host runs (src/tools/settings.ts) WITHOUT seeing a page of it. Each
// is one call in a session of the person's own there (src/tools/session.ts, which says why).
//
//   GET    /tools/callback?<the service's answer>    public: the service an account is at sends the browser back here, and
//                                        it goes on to the app, `/account/return?...`
//   GET    /tools/open/mcp/approve/:id?sessionId&grantId, GET /tools/open/org/:org/connections/:id
//                                        public: the two pages of the server that people are handed a link to. Its route
//                                        sends them here, and they go on to the app
//   POST   /tools/callback {query}       {ended: "connected" | "cancelled" | "failed", integration, connection}
//   GET    /tools/approvals/:id?sessionId&grantId      {status: "pending", ...} | {status: "answered" | "unavailable"}
//   POST   /tools/approvals/:id?sessionId&grantId      {action, content?, remember?}: {status}
//   GET    /tools/waiting                {waiting: [{run, app, name, schedule}]}: the scheduled runs that wait for the
//                                        caller (src/tools/waiting.ts)
//   GET, POST /tools/runs/:run           as an approval, for a scheduled run that asks first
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
import { requirePerson } from "../auth/principal.ts";
import { podSettings } from "../auth/settings.ts";
import { integrationAt } from "../connect/servers.ts";
import type { Env } from "../shared/env.ts";
import { errorAnswer, fail, json } from "../shared/http.ts";
import { at, type JsonObject, readObject } from "../shared/json.ts";
import { agentsPage, endAgent, setAgents } from "./agents.ts";
import { answerTo, approval, requestAt, runAt } from "./approvals.ts";
import {
  asPerson,
  ID_RE,
  isId,
  type Session,
  ToolsFailure,
} from "./session.ts";
import { type ToolsSettings, toolsSettings } from "./settings.ts";
import { waitingFor } from "./waiting.ts";
import {
  finishWebhook,
  stopWebhook,
  webhookRemoved,
  webhookSetup,
} from "./webhooks.ts";

const MAX_QUERY = 8 * 1024;
const PERSON_ONLY =
  "only a person's own token does this: an agent's never answers for its person";

interface Asked {
  readonly session: Session;
  readonly settings: ToolsSettings;
  readonly body: JsonObject;
  readonly query: URLSearchParams;
  /** The name this server is listed under as an integration, which the app's addresses carry. */
  readonly integration: string | null;
}
type Handler = (asked: Asked, ...ids: string[]) => Promise<Response> | Response;

/**
 * The service's answer to an account's sign-in, taken there for the person who came back with it: the server holds whose
 * sign-in it was, so someone else's link connects nothing. `ended`: connected, cancelled (the person said no there) or
 * failed. After the last two the same connection can be tried again.
 */
async function finishSignIn({
  session,
  settings,
  body: { query },
  integration,
}: Asked): Promise<Response> {
  if (typeof query !== "string" || query.length > MAX_QUERY)
    return fail(
      400,
      "bad_callback",
      "`query` is what the service sent the browser back with",
    );
  const callbackUrl = `${settings.toolsCallback}?${query}`;
  const of = await session.call("/api/oauth/callback/resolve", {
    body: { callbackUrl },
  });
  const connection = at(of.data, "connection");
  const organization = at(of.data, "organizationSlug");
  if (!of.ok || !isId(connection) || !isId(organization))
    return fail(410, "sign_in_over", "that sign-in is over: start again");
  const done = await session.call(
    `/api/organizations/${organization}/connections/${connection}/oauth/complete`,
    { body: { callbackUrl } },
  );
  const ended = done.ok
    ? "connected"
    : new URLSearchParams(query).get("error") === "access_denied"
      ? "cancelled"
      : "failed";
  console.log(
    JSON.stringify({
      tools: "account",
      login: session.login,
      outcome: ended === "failed" ? `refused:${done.status}` : ended,
    }),
  );
  return json({ ended, integration, connection });
}

/** Does `then` with where an agent's request waits, when the link is one of those. */
function atRequest(
  id: string,
  query: URLSearchParams,
  then: (path: string) => Promise<Response> | Response,
): Promise<Response> | Response {
  const path = requestAt(id, query);
  return path
    ? then(path)
    : fail(404, "not_found", "that is not a request of an agent's");
}

/** Under `/tools`; `:id` is an id of that server's. */
const ROUTES: readonly (readonly [
  method: string,
  path: string,
  handle: Handler,
])[] = [
  ["POST", "/callback", finishSignIn],
  [
    "GET",
    "/approvals/:id",
    ({ session, query }, id = "") =>
      atRequest(id, query, (path) => approval(session, path)),
  ],
  [
    "POST",
    "/approvals/:id",
    ({ session, query, body }, id = "") =>
      atRequest(id, query, (path) => answerTo(session, path, body)),
  ],
  [
    "GET",
    "/runs/:id",
    ({ session }, id = "") => approval(session, runAt(session, id)),
  ],
  [
    "POST",
    "/runs/:id",
    ({ session, body }, id = "") => answerTo(session, runAt(session, id), body),
  ],
  ["GET", "/agents", ({ session, settings }) => agentsPage(session, settings)],
  [
    "POST",
    "/agents",
    ({ session, settings, body }) => setAgents(session, settings, body),
  ],
  ["DELETE", "/agents/:id", ({ session }, id = "") => endAgent(session, id)],
  [
    "GET",
    "/webhooks/:id/:id",
    ({ session }, app = "", id = "") => webhookSetup(session, app, id),
  ],
  [
    "POST",
    "/webhooks/:id/:id",
    ({ session, body }, app = "", id = "") =>
      finishWebhook(session, app, id, body),
  ],
  [
    "DELETE",
    "/webhooks/:id/:id",
    ({ session }, app = "", id = "") => stopWebhook(session, app, id),
  ],
  [
    "POST",
    "/webhooks/:id/:id/removed",
    ({ session }, app = "", id = "") => webhookRemoved(session, app, id),
  ],
];

function routeOf(
  method: string,
  path: string,
): { handle: Handler; ids: string[] } | null {
  const given = path.split("/");
  for (const [on, pattern, handle] of ROUTES) {
    const wanted = pattern.split("/");
    if (on !== method || wanted.length !== given.length) continue;
    if (
      wanted.every((part, i) =>
        part === ":id" ? ID_RE.test(given[i] ?? "") : part === given[i],
      )
    )
      return { handle, ids: given.filter((_, i) => wanted[i] === ":id") };
  }
  return null;
}

/** Where a browser that came to one of the public addresses goes on to in the app, or null. */
function onwardTo(
  path: string,
  search: string,
  integration: string | null,
): string | null {
  if (path === "/callback")
    return `/account/return${search.length <= MAX_QUERY ? search : ""}`;
  const [, open, kind, second = "", third = "", fourth = "", ...more] =
    path.split("/");
  if (open !== "open" || more.length) return null;
  if (kind === "mcp" && second === "approve" && isId(third) && !fourth)
    return `/approve/${third}${search}`;
  if (kind === "org" && third === "connections" && isId(fourth))
    return integration
      ? `/account/${integration}/${fourth}`
      : "/you/connectors";
  return null;
}

/** Handles /tools/*. A Response, or null when the path is not one. */
export async function toolsRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/tools/")) return null;
  const settings = toolsSettings(env);
  if (!settings)
    return fail(404, "not_found", "this host runs no tools server");
  const path = url.pathname.slice("/tools".length);
  const { method } = request;
  const integration = integrationAt(env, settings.origin);
  const onward =
    method === "GET" ? onwardTo(path, url.search, integration) : null;
  if (onward)
    return new Response(null, {
      status: 302,
      headers: {
        location: podSettings(env).appOrigin + onward,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  const isWaiting = method === "GET" && path === "/waiting";
  const route = routeOf(method, path);
  if (!route && !isWaiting) return fail(404, "not_found", "not found");
  try {
    const principal = await requirePerson(env, request, url, PERSON_ONLY);
    // Asked often and mostly empty: only somebody with such a schedule is looked up there, over their own connection.
    if (!route)
      return json({ waiting: await waitingFor(env, principal.login) });
    const body = method === "POST" ? await readObject(request) : {};
    return await asPerson(env, settings, principal, async (session) =>
      route.handle(
        { session, settings, body, query: url.searchParams, integration },
        ...route.ids,
      ),
    );
  } catch (e) {
    if (!(e instanceof ToolsFailure)) return errorAnswer("tools", e);
    console.error(JSON.stringify({ tools: "failed", error: e.message }));
    return fail(
      502,
      "upstream_unavailable",
      "the tools server did not answer as it should",
    );
  }
}
