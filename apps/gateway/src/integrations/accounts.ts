// Connecting an account to an app of an integration, all of it in the app's own screens.
//
//   Connection  {id, status, app, target?: {app, requirement}}: status is pending, completed or expired. A pending one has
//               `methods`, or `url` when the integration names no method: its own page, where the person finishes. A
//               completed one has `account`, whose it is.
//   Method      {id, kind: "fields", label, fields: [Field]}: what to type in (src/shared/fields.ts), or
//               {id, kind: "sign-in", label, ready, setup?: {redirectUri, guide, clientId, making?, install?}}: `ready` false
//               until the team's OAuth app is saved. `setup` is there for a manager, where the service needs one: `making`
//               is how much of it the service does itself, `install` that it is made and has no projects yet
//               (src/integrations/team-app.ts for both).
import { isObject } from "@clankerlabs/common/core/values";
import { clean, fieldsOf, type FormField } from "../shared/fields.ts";
import { fail, json, noContent } from "../shared/http.ts";
import { at, type JsonObject, list, string } from "../shared/json.ts";
import { appOf } from "./apps.ts";
import {
  type Asked,
  appPath,
  ask,
  audit,
  CHANGE,
  idOf,
  IntegrationError,
  NAME_MAX,
  need,
  objectsOf,
  READ,
} from "./call.ts";
import {
  beginTeamApp,
  forgetInstall,
  type Making,
  makingOf,
  pendingInstall,
  type PendingInstall,
  takeTeamApp,
} from "./team-app.ts";

/** A manager's instructions for making the OAuth app at a service, in Markdown. */
const GUIDE_MAX = 8000;
const CLIENT_ID_MAX = 1024;
const CLIENT_SECRET_MAX = 4096;

type ConnectionStatus = "pending" | "completed" | "expired";
const isStatus = (value: unknown): value is ConnectionStatus =>
  value === "pending" || value === "completed" || value === "expired";

interface ClientSetup {
  readonly redirectUri: string;
  readonly guide: string;
  readonly clientId: string;
  readonly making?: Making;
  readonly install?: PendingInstall;
}
interface FieldsMethod {
  readonly id: string;
  readonly kind: "fields";
  readonly label: string;
  readonly fields: readonly FormField[];
}
interface SignInMethod {
  readonly id: string;
  readonly kind: "sign-in";
  readonly label: string;
  readonly ready: boolean;
  readonly setup?: ClientSetup;
}
type ConnectionMethod = FieldsMethod | SignInMethod;
interface ConnectionView {
  readonly id: string;
  readonly status: ConnectionStatus;
  readonly app: string;
  readonly target?: { readonly app: string; readonly requirement: string };
  readonly account?: string;
  readonly url?: string;
  readonly methods?: readonly ConnectionMethod[];
}

/** A page a person goes on to while connecting an account: https, or http when the integration is itself on this machine. */
function pageOf({ server }: Asked, value: unknown): string | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.username || url.password) return null;
  return url.protocol === "https:" ||
    (url.protocol === "http:" && new URL(server.api).protocol === "http:")
    ? url.href
    : null;
}

const connectionPath = ({ organization }: Asked, id: string): string =>
  `${organization.path}/connections/${encodeURIComponent(id)}`;
const readConnection = (asked: Asked, id: string): Promise<JsonObject> =>
  ask(asked, "GET", connectionPath(asked, id), READ);
/** The ways of connecting that a connection offers, by their id. */
const waysOf = (connection: JsonObject): JsonObject => {
  const auth = at(connection, "provider", "definition", "auth");
  return isObject(auth) ? auth : {};
};

/** The way of connecting that a request names, of those the connection offers. */
function wayAsked(
  { body, server }: Asked,
  connection: JsonObject,
  type: "secrets" | "oauth2",
): { method: string; auth: JsonObject } {
  const ways = waysOf(connection);
  const method = string(body.method);
  const auth = Object.hasOwn(ways, method) ? ways[method] : null;
  if (!isObject(auth) || auth.type !== type)
    throw new IntegrationError(
      400,
      "invalid_input",
      `${server.label} does not connect that account this way`,
    );
  return { method, auth };
}

/** How the team signs in to a service: with an OAuth app it saves once, or with none to save. */
async function signInSetup(
  asked: Asked,
  connection: JsonObject,
  method: string,
): Promise<{
  automatic: boolean;
  issuer: unknown;
  client: { id: string; clientId: string } | null;
}> {
  const provider = need(asked, idOf(at(connection, "provider", "id")));
  const setup = await ask(
    asked,
    "GET",
    `${asked.organization.path}/providers/${encodeURIComponent(provider)}/oauth/${encodeURIComponent(method)}/setup`,
    READ,
  );
  const [client = null] = objectsOf(asked, setup.clients).flatMap((c) => {
    const id = idOf(c.id);
    return id ? [{ id, clientId: string(c.clientId) }] : [];
  });
  return {
    automatic: setup.mode === "automatic",
    issuer: setup.issuer,
    client,
  };
}

async function signInMethod(
  asked: Asked,
  connection: JsonObject,
  id: string,
  auth: JsonObject,
): Promise<SignInMethod> {
  const { automatic, issuer, client } = await signInSetup(
    asked,
    connection,
    id,
  );
  const method: SignInMethod = {
    id,
    kind: "sign-in",
    label: clean(at(connection, "provider", "definition", "name"), NAME_MAX),
    ready: automatic || client !== null,
  };
  if (automatic || !asked.organization.canManage) return method;
  const redirectUri = need(asked, pageOf(asked, connection.redirectUri));
  const making = makingOf(asked, { issuer, scopes: auth.scopes, redirectUri });
  const install =
    making?.by === "button" && client
      ? await pendingInstall(asked, client.clientId)
      : null;
  return {
    ...method,
    setup: {
      redirectUri,
      guide: string(auth.clientGuide).slice(0, GUIDE_MAX),
      clientId: clean(client?.clientId, 200),
      ...(making ? { making } : {}),
      ...(install ? { install } : {}),
    },
  };
}

/** One way to connect an account, as the app draws it. */
async function methodOf(
  asked: Asked,
  connection: JsonObject,
  id: string,
  auth: unknown,
): Promise<ConnectionMethod> {
  if (!isObject(auth)) return need<never>(asked, null);
  if (auth.type !== "secrets") return signInMethod(asked, connection, id, auth);
  const plain = list(auth.plain);
  return {
    id,
    kind: "fields",
    label: clean(auth.label, NAME_MAX),
    fields: need(
      asked,
      fieldsOf(auth.fields, (name) => !plain.includes(name)),
    ),
  };
}

async function connectionView(
  asked: Asked,
  connection: JsonObject,
): Promise<ConnectionView> {
  const status = at(connection, "state", "status");
  const app = idOf(at(connection, "target", "app"));
  const requirement = idOf(at(connection, "target", "requirement"));
  const view = {
    id: need(asked, idOf(connection.id)),
    status: need(asked, isStatus(status) ? status : null),
    app: clean(at(connection, "target", "name"), NAME_MAX),
    // What it is for, so that it can be started again.
    ...(app && requirement ? { target: { app, requirement } } : {}),
  };
  if (view.status === "completed")
    return {
      ...view,
      account: clean(at(connection, "state", "account", "label"), NAME_MAX),
    };
  if (view.status === "expired") return view;
  const ways = Object.entries(waysOf(connection));
  if (!ways.length)
    return { ...view, url: need(asked, pageOf(asked, connection.url)) };
  return {
    ...view,
    methods: await Promise.all(
      ways.map(([id, auth]) => methodOf(asked, connection, id, auth)),
    ),
  };
}

export const showConnection = async (
  asked: Asked,
  id: string,
): Promise<Response> =>
  json(await connectionView(asked, await readConnection(asked, id)));

/** Begins connecting the account an app asks for as `requirement`. */
export async function connectAccount(
  asked: Asked,
  app: string,
  requirement: string,
): Promise<Response> {
  const path = appPath(asked.organization, app);
  // Which kind of account it is comes from the app itself, so nobody shares one by mistake.
  const needed = appOf(await ask(asked, "GET", path, READ))?.needs.find(
    (n) => n.requirement === requirement,
  );
  if (!needed)
    return fail(404, "not_found", "that app asks for no such account");
  const connection = await ask(
    asked,
    "POST",
    `${path}/accounts/${needed.shared ? "app" : "user"}/${encodeURIComponent(requirement)}/connections`,
    CHANGE,
    {},
  );
  audit(asked.server.name, asked.person.login, "account_started");
  return json(await connectionView(asked, connection), 201);
}

export async function submitFields(
  asked: Asked,
  id: string,
): Promise<Response> {
  const { fields } = asked.body;
  if (!isObject(fields))
    return fail(
      400,
      "invalid_input",
      "`fields` is what the account is connected with",
    );
  const { method } = wayAsked(
    asked,
    await readConnection(asked, id),
    "secrets",
  );
  await ask(asked, "POST", `${connectionPath(asked, id)}/submit`, CHANGE, {
    method,
    fields,
  });
  audit(asked.server.name, asked.person.login, "account_connected");
  return showConnection(asked, id);
}

/** Starts the service's own sign-in: the page to go to, or that it is done with no page to go to. */
export async function startSignIn(asked: Asked, id: string): Promise<Response> {
  const connection = await readConnection(asked, id);
  const { method } = wayAsked(asked, connection, "oauth2");
  const { automatic, client } = await signInSetup(asked, connection, method);
  if (!automatic && !client)
    return fail(
      409,
      "client_needed",
      "a manager saves the team's OAuth app for this service first",
    );
  const started = await ask(
    asked,
    "POST",
    `${connectionPath(asked, id)}/oauth/start`,
    CHANGE,
    { method, client: client ? { id: client.id } : { automatic: true } },
  );
  audit(asked.server.name, asked.person.login, "account_sign_in");
  if (started.status === "completed") return json({ id, status: "completed" });
  return json({
    id,
    status: "pending",
    url: need(asked, pageOf(asked, started.authorizationUrl)),
  });
}

/** Saves the team's OAuth app for one way of connecting: everyone signs in through it, that is what it is for. */
async function saveTeamClient(
  asked: Asked,
  connection: JsonObject,
  method: string,
  app: { clientId: string; clientSecret: string | null },
): Promise<void> {
  const path = `${asked.organization.path}/oauth-clients`;
  const { issuer, client } = await signInSetup(asked, connection, method);
  if (client) {
    // A change names the version it was made from, so that two managers never write over each other unseen.
    const { clients } = await ask(asked, "GET", path, READ);
    const revision = at(
      objectsOf(asked, clients).find(
        (c) => at(c, "client", "id") === client.id,
      ),
      "access",
      "revision",
    );
    await ask(
      asked,
      "PATCH",
      `${path}/${encodeURIComponent(client.id)}`,
      CHANGE,
      { ...app, revision: need(asked, revision) },
    );
  } else
    await ask(asked, "POST", path, CHANGE, {
      issuer,
      ...app,
      audience: { kind: "everyone" },
    });
  audit(
    asked.server.name,
    asked.person.login,
    client ? "client_changed" : "client_saved",
  );
}

/** The OAuth app a manager typed in. */
export async function submitClient(
  asked: Asked,
  id: string,
): Promise<Response> {
  const clientId = string(asked.body.clientId).trim();
  const clientSecret = string(asked.body.clientSecret).trim();
  if (
    !clientId ||
    clientId.length > CLIENT_ID_MAX ||
    clientSecret.length > CLIENT_SECRET_MAX
  )
    return fail(
      400,
      "invalid_input",
      "`clientId` is the OAuth app's, and `clientSecret` its secret when it has one",
    );
  const connection = await readConnection(asked, id);
  const { method } = wayAsked(asked, connection, "oauth2");
  await saveTeamClient(asked, connection, method, {
    clientId,
    clientSecret: clientSecret || null,
  });
  return json(await connectionView(asked, connection));
}

/** The button that makes the OAuth app: what the browser posts to the service. */
export async function makeClient(asked: Asked, id: string): Promise<Response> {
  const connection = await readConnection(asked, id);
  const { method, auth } = wayAsked(asked, connection, "oauth2");
  const { setup } = await signInMethod(asked, connection, method, auth);
  if (!setup)
    return fail(
      403,
      "manager_only",
      "only a manager makes the team's app for this service",
    );
  if (setup.making?.by !== "button")
    return fail(400, "invalid_input", "that service makes no app this way");
  return json(
    await beginTeamApp(asked, {
      connection: id,
      method,
      redirectUri: setup.redirectUri,
    }),
  );
}

/** The service made the app, and sent the manager back with a code for it. */
export async function finishClient(
  asked: Asked,
  id: string,
): Promise<Response> {
  const connection = await readConnection(asked, id);
  const { method, ...app } = await takeTeamApp(asked, id);
  wayAsked({ ...asked, body: { method } }, connection, "oauth2");
  await saveTeamClient(asked, connection, method, app);
  return noContent();
}

/** The service sent the manager back from choosing the app's repositories. */
export async function finishInstall(
  asked: Asked,
  id: string,
): Promise<Response> {
  const { methods = [] } = await connectionView(
    asked,
    await readConnection(asked, id),
  );
  const waiting = methods.find((m) => m.kind === "sign-in" && m.setup?.install);
  if (waiting?.kind === "sign-in" && waiting.setup)
    await forgetInstall(asked, waiting.setup.clientId);
  return noContent();
}

export async function removeAccount(
  asked: Asked,
  account: string,
): Promise<Response> {
  await ask(
    asked,
    "DELETE",
    `${asked.organization.path}/accounts/${encodeURIComponent(account)}`,
    CHANGE,
  );
  audit(asked.server.name, asked.person.login, "account_removed");
  return noContent();
}
