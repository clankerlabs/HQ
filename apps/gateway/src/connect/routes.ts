// Connected services: a person links their own account at an HTTP MCP server with a click. Their pod's provision reads
// the credential through the broker, and the gateway uses an integration's for them; no human copies a key, no host owner
// seeds one per developer, and nobody registers anything at the service.
//
//   GET    /connect                  {servers: [{name, label, service, host, purpose, connected, login?, since?, account?,
//                                    workspaces?, manageUrl?, hosted?, access?, revokePending?}]}
//                                    `service` is what people call it (both rows of one service say the same, so the app
//                                    shows ONE card) and `host` where to ask for access. `purpose`: `agents` (the key the
//                                    pod's agents use) or `app` (the person's own connection to an integration), two
//                                    separate approvals. `access: "refused"`: the service said in the last day that the
//                                    team has no access. `revokePending`: a credential of an ended connection is still
//                                    valid there, and is being taken back
//   POST   /connect                  the person and their agents are connected to the tools server this host runs, where
//                                    they are not yet; the same answer as GET. Nobody is asked: HQ is that server's only
//                                    sign-in, so the app does this when it is opened. What the person's agents may use
//                                    there is their own choice (src/integrations/routes.ts), and this never widens it
//   GET    /connect/:name/client.json PUBLIC: the client document an authorization server reads (src/connect/oauth.ts)
//   POST   /connect/:name/start      {url}: where the person's browser goes to agree. The start is kept 10 minutes, for one
//                                    use. The body carries nothing: what the connection covers is chosen at the service.
//                                    For the tools server this host runs the person's tap is the consent, so the
//                                    connection is made at once and `url` is where the callback would end
//   GET    /connect/:name/callback   the browser's way back. A browser here proves nothing about who started the
//                                    connection (the authorize URL can be sent to somebody else), so this only sends it on
//                                    to the app, where the person's session is
//   POST   /connect/:name/callback   {code, state, error?, iss?}: {location}. The app finishes it, as the signed-in
//                                    person. The start is spent whoever asks, and must name the caller; then the code is
//                                    exchanged, and with a `mintUrl` the tokens are used once for a durable key
//   DELETE /connect/:name            204: the row goes, and its credential is taken back at the service
//
// `location` is `<app>/you/connectors?connected=<name>`, or `?connect_error=<short code>`, never the server's own text. A
// service that answers ACCESS_REQUIRED or ORG_MEMBERSHIP_REQUIRED did not fail: the team has no access there yet. That is
// `connect_error=access&service=<what people call it>&host=<where to ask>`, and what the person held there is cleared.
import { messageOf } from "@clankerlabs/common/core/values";
import { authStore } from "../auth/client.ts";
import { requirePerson, type Principal } from "../auth/principal.ts";
import { podSettings } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { base64url, randomBytes, sha256 } from "../shared/encoding.ts";
import {
  errorAnswer,
  fail,
  json,
  noContent,
  Refused,
  text,
} from "../shared/http.ts";
import { readObject, string } from "../shared/json.ts";
import { consentHere, ToolsFailure } from "../tools/session.ts";
import { isHosted } from "../tools/settings.ts";
import { discover } from "./discovery.ts";
import { ConnectFailure, type FailureCode } from "./failure.ts";
import {
  authorizeUrlFor,
  clientDocument,
  clientIdFor,
  exchangeCode,
  mintKey,
  pkcePair,
} from "./oauth.ts";
import { abandon, revokeNow } from "./revoke.ts";
import {
  connectServers,
  type ConnectServer,
  isIntegration,
  serviceHost,
  serviceLabel,
} from "./servers.ts";
import { type Summary, storedSummary } from "./summary.ts";
import { connectKey, type Credential, openValue, sealValue } from "./vault.ts";

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_MAX = 2048;

/** What every route needs: the key, the public origin (the callback) and the app's (where a browser lands). */
interface Settings {
  readonly key: CryptoKey;
  readonly publicOrigin: string;
  readonly appOrigin: string;
  readonly servers: readonly ConnectServer[];
}

async function settingsOf(env: Env): Promise<Settings> {
  const key = await connectKey(env);
  if (!key)
    throw new Refused(
      503,
      "not_configured",
      "connect is not configured: this server holds no GATEWAY_CONNECT_KEY",
    );
  const publicOrigin = (env.GATEWAY_PUBLIC_ORIGIN ?? "")
    .trim()
    .replace(/\/+$/, "");
  const { appOrigin } = podSettings(env);
  if (!publicOrigin || !appOrigin)
    throw new Refused(
      503,
      "not_configured",
      "connect is not configured: this server knows no public origin (GATEWAY_PUBLIC_ORIGIN) or app origin (GATEWAY_APP_ORIGIN)",
    );
  return { key, publicOrigin, appOrigin, servers: connectServers(env) };
}

const audit = (
  name: string,
  login: string,
  outcome: string,
  more: object = {},
): void =>
  console.log(JSON.stringify({ connect: name, login, outcome, ...more }));

// ---- what is connected ----------------------------------------------------------------

async function connectionsOf(env: Env, { servers }: Settings, login: string) {
  const store = authStore(env).connections;
  const [held, pending, refused] = await Promise.all([
    store.list(login),
    store.notRevoked(login),
    store.refusals(login),
  ]);
  return {
    servers: servers.map((server) => {
      const { name, label, url } = server;
      const row = held.find((r) => r.name === name);
      return {
        name,
        label,
        service: serviceLabel(server, servers),
        host: serviceHost(server),
        purpose: isIntegration(server) ? "app" : "agents",
        ...(isHosted(env, url) ? { hosted: true } : {}),
        ...(pending.includes(name) ? { revokePending: true } : {}),
        ...(row
          ? {
              connected: true,
              login: row.login,
              since: row.created_at,
              ...storedSummary(row.summary),
            }
          : {
              connected: false,
              ...(refused.includes(name) ? { access: "refused" } : {}),
            }),
      };
    }),
  };
}

// ---- making a connection --------------------------------------------------------------

/** Begins the person's connection to `server`: where their browser goes next. */
async function begin(
  env: Env,
  settings: Settings,
  server: ConnectServer,
  principal: Principal,
): Promise<string> {
  const { name, label } = server;
  try {
    // The endpoints first: a server that cannot be connected keeps no state.
    const endpoints = await discover(server);
    const clientId = await clientIdFor(
      server,
      endpoints,
      settings.publicOrigin,
    );
    const state = base64url(randomBytes(32));
    const { verifier, challenge } = await pkcePair();
    // The verifier is sealed like a row, so what is kept holds nothing a copied volume can use. With it goes the issuer
    // the request went to: the response's `iss` is held against it.
    const value = await sealValue(settings.key, principal.login, name, {
      verifier,
      clientId,
      issuerId: endpoints.issuerId,
      issuerParameter: endpoints.issuerParameter,
    });
    await authStore(env).connections.putState(
      await sha256(state),
      { login: principal.login, github_id: principal.github_id, name, value },
      STATE_TTL_MS,
    );
    const page = authorizeUrlFor(server, endpoints, {
      publicOrigin: settings.publicOrigin,
      clientId,
      state,
      challenge,
    });
    const given = await consentHere(env, principal, page, {
      agents: !isIntegration(server),
    });
    return given
      ? await finish(
          env,
          settings,
          server,
          Object.fromEntries(given),
          principal.login,
        )
      : page;
  } catch (e) {
    if (e instanceof ConnectFailure) {
      audit(name, principal.login, `refused:${e.code}`);
      throw new Refused(
        502,
        e.code,
        e.code === "unsupported"
          ? `${label} does not support connecting: it takes neither a client metadata document nor a registration, or no PKCE`
          : `${label}'s sign-in could not be discovered`,
      );
    }
    if (e instanceof ToolsFailure) {
      console.error(
        JSON.stringify({
          connect: name,
          login: principal.login,
          outcome: "refused:failed",
          detail: e.message,
        }),
      );
      throw new Refused(502, "failed", `${label} did not answer as it should`);
    }
    throw e;
  }
}

const linking = new Map<string, Promise<boolean>>(); // by login: two tabs opened together make one link

/** Connects the person and their agents to the tools server this host runs, where they are not. False: it could not be done. */
function linkHosted(
  env: Env,
  settings: Settings,
  principal: Principal,
): Promise<boolean> {
  const link = async () => {
    const held = await authStore(env).connections.list(principal.login);
    for (const server of settings.servers) {
      if (
        !isHosted(env, server.url) ||
        held.some((r) => r.name === server.name)
      )
        continue;
      if (
        new URL(await begin(env, settings, server, principal)).searchParams.get(
          "connected",
        ) !== server.name
      )
        return false;
    }
    return true;
  };
  const running =
    linking.get(principal.login) ??
    link()
      .catch(() => false)
      .finally(() => linking.delete(principal.login));
  linking.set(principal.login, running);
  return running;
}

/** What the service answered with: `code`, `state`, `error`, `iss`. */
type Answer = Readonly<Record<string, string | undefined>>;

/** The start an answer belongs to, spent; or why there is none for this person. */
async function startOf(
  env: Env,
  settings: Settings,
  name: string,
  answer: Answer,
  login: string,
): Promise<
  { verifier: string; clientId: string; github_id: number } | "state" | "issuer"
> {
  // Before anything else is read: an answer to nothing this server started is refused.
  if (!STATE_RE.test(answer.state ?? "")) return "state";
  const start = await authStore(env).connections.takeState(
    await sha256(answer.state ?? ""),
    name,
  );
  // It is spent now, and the caller's only if they started it: a link handed to somebody else completes nothing, and no
  // key is stored under, or delivered to, the person who made the link.
  if (start?.login !== login) return "state";
  const { verifier, clientId, issuerId, issuerParameter } =
    (await openValue(settings.key, login, name, start.value)) ?? {};
  if (typeof verifier !== "string" || typeof clientId !== "string")
    return "state";
  // RFC 9207: the response says which issuer it comes from, and it must be the one the request went to.
  if (
    answer.iss === undefined
      ? issuerParameter === true
      : answer.iss !== issuerId
  )
    return "issuer";
  return { verifier, clientId, github_id: start.github_id };
}

/** Finishes a connection with what the service answered: the app's address the person ends at. */
async function finish(
  env: Env,
  settings: Settings,
  server: ConnectServer,
  answer: Answer,
  login: string,
): Promise<string> {
  const { name } = server;
  const store = authStore(env).connections;
  const back = (query: Record<string, string>) =>
    `${settings.appOrigin}/you/connectors?${new URLSearchParams(query)}`;
  const refused = (
    code: FailureCode | "state" | "issuer" | "denied" | "failed",
    more: object = {},
  ) => {
    audit(name, login, `refused:${code}`, more);
    if (code === "access")
      return back({
        connect_error: code,
        service: serviceLabel(server, settings.servers),
        host: serviceHost(server),
      });
    // The app words the codes it knows: an answer from another issuer is a connection that did not start here.
    return back({ connect_error: code === "issuer" ? "state" : code });
  };

  const start = await startOf(env, settings, name, answer, login);
  if (typeof start === "string") return refused(start);
  if (answer.error)
    return refused(answer.error === "access_denied" ? "denied" : "token");
  const { code } = answer;
  if (!code || code.length > CODE_MAX) return refused("bad_code");
  // The connection there is on arrival: a refusal of access clears THAT one, and nothing newer (another callback may
  // finish while this one waits for the issuer).
  const held = await store.one(login, name).catch(() => null);
  try {
    const { credential, summary } = await credentialFor(settings, server, {
      ...start,
      code,
    });
    const made = {
      login,
      name,
      github_id: start.github_id,
      kind: "key" in credential ? "key" : "oauth",
      blob: await sealValue(settings.key, login, name, credential),
      expires_at: "key" in credential ? null : (credential.expires_at ?? null),
      summary,
    } as const;
    const revocation = await store.save(made).catch(async (e: unknown) => {
      // The credential exists at the service and nowhere here: it must not stay valid.
      await abandon(env, settings.key, server, login, credential);
      throw e;
    });
    // Connecting again replaced a connection: its credential is in the outbox, tried now.
    if (revocation !== null) await revokeNow(env, revocation);
    audit(name, login, "connected");
    return back({ connected: name });
  } catch (e) {
    if (!(e instanceof ConnectFailure))
      return refused("failed", { detail: messageOf(e).slice(0, 200) });
    if (e.code === "access")
      await accessRefused(env, login, name, held?.generation).catch(
        () => undefined,
      );
    return refused(e.code);
  }
}

/** The code exchanged, and with a `mintUrl` the tokens used once for the key that is kept. */
async function credentialFor(
  settings: Settings,
  server: ConnectServer,
  start: { code: string; verifier: string; clientId: string },
): Promise<{ credential: Credential; summary: Summary | null }> {
  const endpoints = await discover(server);
  const tokens = await exchangeCode(server, endpoints, {
    ...start,
    publicOrigin: settings.publicOrigin,
  });
  if (!server.mintUrl) return { credential: tokens, summary: null };
  const { key, summary } = await mintKey(
    server,
    server.mintUrl,
    tokens.access_token,
    endpoints.issuer,
  );
  return { credential: { key }, summary };
}

// Access not granted is a finding about the team, not a failure of ours: whatever this person held for the service stops
// working with it, so it is cleared, and the app does not send them there to fail again.
async function accessRefused(
  env: Env,
  login: string,
  name: string,
  generation: number | undefined,
): Promise<void> {
  const store = authStore(env).connections;
  if (generation !== undefined) {
    const { revocation } = await store.end(
      login,
      name,
      "access_refused",
      generation,
    );
    if (revocation !== null) await revokeNow(env, revocation);
  }
  await store.refused(login, name);
}

// The browser's hop: of what the service sent, each part goes on to the app if it has the shape of one.
const RELAYED: Readonly<Record<string, RegExp>> = {
  state: STATE_RE,
  code: /^.{1,2048}$/s,
  error: /^[A-Za-z0-9_.-]{1,64}$/,
  iss: /^[\x21-\x7e]{1,2048}$/,
};

const redirect = (location: string): Response =>
  text("on to the app\n", 302, { location });

function relay(
  { appOrigin }: Settings,
  server: ConnectServer | undefined,
  url: URL,
): Response {
  if (!server)
    return redirect(`${appOrigin}/you/connectors?connect_error=unknown_server`);
  const query = new URLSearchParams();
  for (const [name, shape] of Object.entries(RELAYED)) {
    const value = url.searchParams.get(name);
    if (value && shape.test(value)) query.set(name, value);
  }
  return redirect(`${appOrigin}/connect/${server.name}/callback?${query}`);
}

async function disconnect(
  env: Env,
  name: string,
  login: string,
): Promise<Response> {
  const { removed, revocation } = await authStore(env).connections.end(
    login,
    name,
    "disconnect",
  );
  if (removed)
    audit(name, login, "disconnected", {
      revoked: revocation !== null && (await revokeNow(env, revocation)),
    });
  return noContent();
}

// ---- the routes -------------------------------------------------------------------------

/** Handles /connect and /connect/:name[/start|/callback|/client.json]. A Response, or null when the path is not one. */
export async function connectRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const [, root, name, verb = "", ...more] = url.pathname
    .replace(/\/+$/, "")
    .split("/");
  if (root !== "connect") return null;
  if (more.length) return fail(404, "not_found", "not found");
  try {
    return await route(env, request, url, name, verb);
  } catch (e) {
    return errorAnswer("connect", e);
  }
}

async function route(
  env: Env,
  request: Request,
  url: URL,
  name: string | undefined,
  verb: string,
): Promise<Response> {
  const settings = await settingsOf(env);
  const { method } = request;
  const server = settings.servers.find((x) => x.name === name);
  if (verb === "callback" && method === "GET")
    return relay(settings, server, url);
  if (verb === "client.json") {
    if (method !== "GET" && method !== "HEAD")
      return fail(
        405,
        "method_not_allowed",
        "the client document is read with GET",
      );
    return server
      ? json(clientDocument(server, settings.publicOrigin), 200, {
          "cache-control": "public, max-age=300",
        })
      : unknownServer(name);
  }

  const principal = await requirePerson(
    env,
    request,
    url,
    "only a person's own token connects a service",
  );
  if (name === undefined) {
    if (method !== "GET" && method !== "POST")
      return fail(
        405,
        "method_not_allowed",
        "GET /connect lists your connections, POST /connect makes the ones this host needs no word for",
      );
    if (method === "POST" && !(await linkHosted(env, settings, principal)))
      return fail(
        502,
        "connectors_unavailable",
        "the tools server of this host did not answer as it should",
      );
    return json(await connectionsOf(env, settings, principal.login));
  }
  if (verb === "callback" && method === "POST") {
    if (!server)
      return json({
        location: `${settings.appOrigin}/you/connectors?connect_error=unknown_server`,
      });
    const { code, state, error, iss } = await readObject(request);
    const given = Object.entries({ code, state, error, iss }).filter(
      (e): e is [string, string] => typeof e[1] === "string",
    );
    return json({
      location: await finish(
        env,
        settings,
        server,
        Object.fromEntries(given),
        principal.login,
      ),
    });
  }
  if (!server) return unknownServer(name);
  if (verb === "start" && method === "POST")
    return json({ url: await begin(env, settings, server, principal) });
  if (verb === "" && method === "DELETE")
    return disconnect(env, server.name, principal.login);
  if (!["", "start", "callback"].includes(verb))
    return fail(404, "not_found", "not found");
  return fail(
    405,
    "method_not_allowed",
    "POST /connect/:name/start begins a connection, DELETE /connect/:name ends it",
  );
}

const unknownServer = (name: string | undefined): Response =>
  fail(
    404,
    "unknown_server",
    `this server lists no service named ${string(name)}`,
  );
