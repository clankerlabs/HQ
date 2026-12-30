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
// Who is admitted is this server's gates, unchanged (src/auth.js `githubIdentity`: the
// user list and the organisation; the repository gate), enforced at Better Auth's own
// boundary by the shared access gate (`@clankerlabs/common/auth`): at the write of an
// account and at the creation of a session, so a refused person leaves no session.
//
// The GitHub token is used for those checks and is never kept: the bridge blanks it from
// the account row as it deletes the session.
//
// The stack is imported where it is built, not at the top: the server's tests load this
// module's neighbours under Node, which cannot read the shared package's TypeScript (the
// bundle can, and holds all of it).

/** The provider id, and so the callback path GitHub's OAuth app has registered. */
export const WEB_PROVIDER = "github";
/** The callback the OAuth app registers: `<app origin>/auth/callback/github` (the app's backend forwards it). */
const WEB_CALLBACK_PATH = `/auth/callback/${WEB_PROVIDER}`;
/** The paths the Worker forwards to Better Auth: the start and the callback. Nothing else of it is reachable. */
export const WEB_FORWARDED = new Set([`POST /auth/sign-in/social`, `GET ${WEB_CALLBACK_PATH}`]);

/** The cookie that ties a sign-in under way to the browser it began in (Better Auth's name for it). */
const STATE_COOKIE = "__Host-better-auth.state";

/** The state cookie a callback request carries, "" for none. */
export function callbackCookie(request) {
  const pairs = (request.headers.get("cookie") ?? "").split(";").map((p) => p.trim());
  return pairs.find((p) => p.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1) ?? "";
}

/**
 * The callback's headers without the line that expires the state cookie: a repeat of the callback is known by
 * it (src/auth.js `webCallback`). The state is spent on this server either way, and the app's backend expires the
 * cookie when the sign-in finishes or fails.
 */
export function keepStateCookie(headers) {
  const out = new Headers(headers);
  out.delete("set-cookie");
  for (const c of headers.getSetCookie()) if (!c.startsWith(`${STATE_COOKIE}=`)) out.append("set-cookie", c);
  return out;
}

/** The sentence a refused person's record carries (never matched by code). */
const REFUSAL_MESSAGE = "This GitHub account does not have access to this server.";

/** What a refusal looks like to the shared gate: an error with a `reason` and the person's login. */
export function refusal(reason, githubLogin = null) {
  return Object.assign(new Error(reason), { reason, githubLogin });
}

/**
 * Is the web flow configured: sign-in on, an OAuth client id and secret, the broker secret
 * (Better Auth's own secret is derived from it, below) and an app origin to come back to?
 * The answer `/auth/config` reports as `web_flow`.
 */
export function webFlowSettings(env, gh, pod) {
  return {
    enabled: gh.mode === "github" && !!(gh.clientId && gh.clientSecret && env.GATEWAY_BROKER_SECRET && pod.appOrigin),
    appOrigin: pod.appOrigin,
  };
}

// Better Auth signs its cookies with a key derived from the broker secret under its own
// domain, the way the pod cookie's key is (src/auth.js): no second secret to seed, and a
// value that is never the broker's own. Rotating the broker secret ends a sign-in under way,
// seconds of state, and nothing else.
async function webSecret(env) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(String(env.GATEWAY_BROKER_SECRET)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode("factory-web-auth"));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

// How long a Better Auth session lives: from the callback to the bridge. The alarm's sweep reads it too.
export const WEB_SESSION_SECONDS = 600;

/**
 * The Better Auth instance of the `Auth` object, or null when the web flow is off.
 * `admit` is the gate: given the GitHub token Better Auth holds for a person, it returns when
 * they may sign in and throws `refusal(...)` when they may not.
 */
export async function buildWebAuth({ env, sql, gh, pod, admit }) {
  const flow = webFlowSettings(env, gh, pod);
  if (!flow.enabled) return null;
  const [{ createAuth }, { doSqliteDialect, ensureBetterAuthTables }, { genericOAuth }, { Kysely }] = await Promise.all([
    import("@clankerlabs/common/auth/better-auth"),
    import("@clankerlabs/common/auth/adapters/do-sqlite"),
    import("better-auth/plugins/generic-oauth"),
    import("kysely"),
  ]);
  ensureBetterAuthTables(sql);
  const scope = gh.orgs.length ? ["read:org"] : [];
  return createAuth({
    appName: "gateway",
    baseURL: flow.appOrigin,
    secret: await webSecret(env),
    database: { db: new Kysely({ dialect: doSqliteDialect(sql) }), type: "sqlite" },
    trustedOrigins: [flow.appOrigin],
    gate: {
      enabled: () => true,
      admit: ({ provider, githubUserId, accessToken }) => admit({ provider, githubUserId, accessToken }),
      refusalMessage: REFUSAL_MESSAGE,
    },
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: WEB_PROVIDER,
            clientId: gh.clientId,
            clientSecret: gh.clientSecret,
            authorizationUrl: `${gh.url}/login/oauth/authorize`,
            tokenUrl: `${gh.url}/login/oauth/access_token`,
            // The callback registered on GitHub's OAuth app: the path Better Auth serves a provider's callback at.
            redirectURI: `${flow.appOrigin}${WEB_CALLBACK_PATH}`,
            scopes: scope,
            // Identity needs no scope and no e-mail address: the account's e-mail is the
            // stable no-reply form, so a person with a private address signs in like anyone.
            getUserInfo: async (tokens) => {
              if (!tokens.accessToken) return null;
              const res = await fetch(`${gh.api}/user`, {
                headers: {
                  authorization: `Bearer ${tokens.accessToken}`,
                  accept: "application/vnd.github+json",
                  "user-agent": "gateway",
                  "x-github-api-version": "2022-11-28",
                },
              });
              if (!res.ok) return null;
              const user = await res.json();
              if (!Number.isInteger(user.id) || typeof user.login !== "string" || !user.login) return null;
              return {
                id: String(user.id),
                name: user.login,
                email: `${user.id}+${user.login.toLowerCase()}@users.noreply.github.com`,
                emailVerified: false,
                image: typeof user.avatar_url === "string" ? user.avatar_url : undefined,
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
