// The web sign-in: Better Auth as the LOGIN layer of the redirect flow, run inside the
// `Auth` Durable Object over its SQLite (the one place `ctx.storage.sql` is reachable).
//
// What Better Auth owns here: the redirect to GitHub, the state, the callback, the code
// exchange with the OAuth client secret (only this server holds it) and a short-lived
// session of its own. What it does NOT own: the credential. The app's backend asks
// `POST /auth/session` right after the callback, and that route turns the Better Auth
// session into the gateway token this server has always issued (`cbt_...`, hashed in
// `tokens`, the same row the device flow and `coordinator login` mint) and deletes the
// session. Everything downstream -- the token's checks, agents, the broker, the pod gate
// -- is unchanged and never sees Better Auth.
//
// Who is admitted is this server's gates, unchanged (`webAdmit`, src/auth/gates.ts), enforced at Better Auth's own
// boundary by the shared access gate (`@clankerlabs/common/auth`): at the write of an
// account and at the creation of a session, so a refused person leaves no session.
//
// The GitHub token is used for those checks and is never kept: the bridge blanks it from
// the account row as it deletes the session.
//
import type { AdmitInput } from "@clankerlabs/common/auth";
import { createAuth } from "@clankerlabs/common/auth/better-auth";
import {
  doSqliteDialect,
  ensureBetterAuthTables,
} from "@clankerlabs/common/auth/adapters/do-sqlite";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { Kysely } from "kysely";
import type { Settings } from "../shared/env.ts";
import { hmacHex } from "../shared/encoding.ts";
import { at, readJson, string } from "../shared/json.ts";
import {
  type GithubSettings,
  type PodSettings,
  signInScope,
} from "./settings.ts";

/** The provider id, and so the callback path GitHub's OAuth app has registered. */
export const WEB_PROVIDER = "github";
/** The callback the OAuth app registers: `<app origin>/auth/callback/github` (the app's backend forwards it). */
const WEB_CALLBACK_PATH = `/auth/callback/${WEB_PROVIDER}`;
/** The paths the Worker forwards to Better Auth: the start and the callback. Nothing else of it is reachable. */
export const WEB_FORWARDED = new Set([
  `POST /auth/sign-in/social`,
  `GET ${WEB_CALLBACK_PATH}`,
]);

/** The cookie that ties a sign-in under way to the browser it began in (Better Auth's name for it). */
const STATE_COOKIE = "__Host-better-auth.state";

/** The state cookie a callback request carries, "" for none. */
export function callbackCookie(request: Request): string {
  const pairs = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((p) => p.trim());
  return (
    pairs
      .find((p) => p.startsWith(`${STATE_COOKIE}=`))
      ?.slice(STATE_COOKIE.length + 1) ?? ""
  );
}

/**
 * The callback's headers without the line that expires the state cookie: a repeat of the callback is known by
 * it (`WebSignIn`, src/auth/web-sign-in.ts). The state is spent on this server either way, and the app's backend
 * expires the cookie when the sign-in finishes or fails.
 */
export function keepStateCookie(headers: Headers): Headers {
  const out = new Headers(headers);
  out.delete("set-cookie");
  for (const c of headers.getSetCookie())
    if (!c.startsWith(`${STATE_COOKIE}=`)) out.append("set-cookie", c);
  return out;
}

/** The sentence a refused person's record carries (never matched by code). */
const REFUSAL_MESSAGE =
  "This GitHub account does not have access to this server.";

/** The gate: returns when the person whose GitHub token this is may sign in, and throws a `signInRefusal` when not. */
export type WebAdmit = (input: AdmitInput) => Promise<void>;

/** What a refusal looks like to the shared gate: an error with a `reason` and the person's login. */
export function signInRefusal(
  reason: string,
  githubLogin: string | null = null,
): Error {
  return Object.assign(new Error(reason), { reason, githubLogin });
}

/**
 * Is the web flow on: sign-in on, an OAuth client id and secret, the broker secret
 * (Better Auth's own secret is derived from it, below) and an app origin to come back to?
 * The answer `/auth/config` reports as `web_flow`.
 */
export const webFlowOn = (
  env: Settings,
  github: GithubSettings,
  pod: PodSettings,
): boolean =>
  github.mode === "github" &&
  !!(
    github.clientId &&
    github.clientSecret &&
    env.GATEWAY_BROKER_SECRET &&
    pod.appOrigin
  );

// Better Auth signs its cookies with a key derived from the broker secret under its own
// domain, the way the pod cookie's key is (src/auth/pod-gate.ts): no second secret to seed, and a
// value that is never the broker's own. Rotating the broker secret ends a sign-in under way,
// seconds of state, and nothing else.
const webSecret = (env: Settings): Promise<string> =>
  hmacHex(env.GATEWAY_BROKER_SECRET ?? "", "factory-web-auth");

// How long a Better Auth session lives: from the callback to the bridge. The alarm's sweep reads it too.
export const WEB_SESSION_SECONDS = 600;

interface WebAuthParts {
  readonly env: Settings;
  readonly sql: SqlStorage;
  readonly github: GithubSettings;
  readonly pod: PodSettings;
  readonly admit: WebAdmit;
}

export type WebAuth = ReturnType<typeof createWebAuth>;

/** The Better Auth instance of the `Auth` object, or null when the web flow is off. */
export async function buildWebAuth(
  parts: WebAuthParts,
): Promise<WebAuth | null> {
  if (!webFlowOn(parts.env, parts.github, parts.pod)) return null;
  ensureBetterAuthTables(parts.sql);
  return createWebAuth(parts, await webSecret(parts.env));
}

function createWebAuth(
  { sql, github, pod: { appOrigin }, admit }: WebAuthParts,
  secret: string,
) {
  return createAuth({
    appName: "gateway",
    baseURL: appOrigin,
    secret,
    database: {
      db: new Kysely({ dialect: doSqliteDialect(sql) }),
      type: "sqlite",
    },
    trustedOrigins: [appOrigin],
    gate: {
      enabled: () => true,
      admit,
      refusalMessage: REFUSAL_MESSAGE,
    },
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: WEB_PROVIDER,
            clientId: github.clientId,
            clientSecret: github.clientSecret,
            authorizationUrl: `${github.url}/login/oauth/authorize`,
            tokenUrl: `${github.url}/login/oauth/access_token`,
            // The callback registered on GitHub's OAuth app: the path Better Auth serves a provider's callback at.
            redirectURI: `${appOrigin}${WEB_CALLBACK_PATH}`,
            scopes: signInScope(github).split(" ").filter(Boolean),
            // Identity needs no scope and no e-mail address: the account's e-mail is the
            // stable no-reply form, so a person with a private address signs in like anyone.
            getUserInfo: async (tokens) => {
              if (!tokens.accessToken) return null;
              const response = await fetch(`${github.api}/user`, {
                headers: {
                  authorization: `Bearer ${tokens.accessToken}`,
                  accept: "application/vnd.github+json",
                  "user-agent": "gateway",
                  "x-github-api-version": "2022-11-28",
                },
              });
              if (!response.ok) return null;
              const user = await readJson(response);
              const id = at(user, "id");
              const login = string(at(user, "login"));
              if (!Number.isInteger(id) || !login) return null;
              const image = string(at(user, "avatar_url"));
              return {
                id: String(id),
                name: login,
                email: `${id}+${login.toLowerCase()}@users.noreply.github.com`,
                emailVerified: false,
                ...(image ? { image } : {}),
              };
            },
          },
        ],
      }),
    ],
    extra: {
      // This server limits what it serves itself; every sign-in arrives from the app's backend.
      rateLimit: { enabled: false },
      telemetry: { enabled: false },
      // A short session: it lives from the callback to the bridge, seconds.
      session: { expiresIn: WEB_SESSION_SECONDS },
      onAPIError: { errorURL: "/login" },
    },
  });
}
