// apps/client/pages/_worker.ts -- the Cloudflare Pages worker in front of app.<zone>.
//
// Dependency-free: `vite build` writes this file, with its types taken out, as `_worker.js`
// beside the app, and the directory is uploaded as ONE Pages artifact. It runs in Pages "advanced
// mode" -- when `_worker.js` is present at the root of the upload, EVERY
// request enters here and static files are only served when this file asks
// `env.ASSETS` for them.
//
// The app's backend is gateway (apps/gateway/ in this repository), the
// host's coordination server at API_ORIGIN (a Pages environment
// variable; unset: the origin deploy.yml stamped in, else `https://api.<zone>` for
// the `app.<zone>` this worker is served on -- it never names a host itself). This worker is
// the app's backend-for-frontend: the browser never holds a gateway token in
// script.
//
//   0. SIGN-IN: GITHUB'S REDIRECT FLOW, RUN BY BETTER AUTH IN GATEWAY.
//      `GET /auth/github/start` asks gateway to start it (`POST /auth/sign-in/social`,
//      with this app's Origin) and answers a 302 to GitHub's authorize page, carrying
//      Better Auth's own state cookie (`__Host-better-auth.*`: only this host can set one) and
//      the sign-in's own nonce cookie (`__Host-cn_signin`, also in the finish URL as `n`, which
//      `/auth/finish` compares before it exchanges anything). GitHub sends the person back to
//      `GET /auth/callback/github?code&state` -- the callback registered on the OAuth
//      app. This worker forwards it to gateway (`GET /auth/callback/github`) with
//      that state cookie ONLY: gateway checks the state, exchanges the code with the
//      client secret (which only it holds), applies the admission gate and answers a
//      302 to `/auth/finish` with a Better Auth session cookie that lives for seconds.
//      `GET /auth/finish` hands that cookie to gateway (`POST /auth/session`), which
//      exchanges it ONCE for a gateway token, takes the token out of the answer into
//      the session cookie and 302s to the page the person was going to. The browser
//      never sees the code's token, the secret or the gateway token, and the Better
//      Auth cookies are forwarded to gateway's sign-in routes alone (never the session
//      cookie below), cleared when the exchange is done.
//      THERE IS NO DEVICE (TYPED-CODE) FLOW HERE: the app is web-only, and
//      the device flow is the CLI's (`coordinator login` talks to gateway
//      directly). The session cookie is `__Host-` prefixed (SESSION_COOKIE:
//      Secure, Path=/, no Domain, so no other host of the zone can set or
//      read it); the script sees who signed in, never the credential.
//      The sign-in's two start/callback requests carry the visitor's address to gateway for its
//      per-address limit: `x-gateway-client-ip` plus a MAC over (address, minute) under the
//      shared secret `GATEWAY_EDGE_SECRET`, sent only when that secret is set (gateway believes
//      the address only when the MAC verifies; a visitor's own copy of either header is never
//      forwarded). No secret: nothing is sent and one notice is logged.
//      `POST /auth/logout` revokes the token on gateway and clears the
//      cookie. `GET /auth/config`, `/auth/whoami` and `/auth/teams` are forwarded; no
//      other `/auth/*` path is (token minting and listing are the CLI's) --
//      `GET /auth/pod` is this worker's own route, job 6, and `GET /auth/tools` (the sign-in of the
//      host's tools server, answered by gateway's `POST /sign-in/authorize`) is job 9.
//
//   1. GATE THE APP. Every route but `/login` needs a session: the cookie,
//      checked with gateway's `GET /auth/whoami` (the verdict cached in
//      memory per token for SESSION_TTL_MS, so a page load is one probe).
//      No session: a route is a 302 to `/login` (with `?next=` for a deep
//      link). THE SHELL IS PUBLIC: `/login`, the hashed bundles under
//      `/assets/` and the root files with an extension are served to anyone,
//      because the login page IS the app -- one HTML shell running the same
//      bundle as every route. What is behind the session is every byte of
//      DATA.
//
//   2. PROXY THE WORKSPACE ROUTES. `/w/*` is forwarded to gateway with
//      `Authorization: Bearer <the cookie's token>`; without the cookie it
//      is a 401 JSON and never leaves this worker. The browser's own Cookie
//      and Authorization headers never cross. A state-changing request
//      (anything but GET/HEAD) must come from THIS origin (`Origin` present and equal;
//      a write with none is refused), and a
//      body must be JSON: `SameSite=Lax` alone would let a page on another
//      host of the zone (a pod's dev server is one) post a form here.
//      `/w/<ws>/events?wait=` is a long poll; the upstream body is returned
//      as the stream fetch() handed back.
//
//      THE BOARDS (`/b`, `/b/<board>/...`: gateway's boards, the open board
//      protocol) are forwarded the same way and under the same rules, with
//      three differences that are the protocol's: its live feed is a stream
//      (`Accept: text/event-stream`), relayed as it arrives and resumed with
//      `Last-Event-ID`; an attachment is uploaded as its raw bytes, the one
//      body that is not JSON, taken only on `POST /b/<board>/attachments`
//      with an `Origin` that IS this app's (present, not merely not foreign)
//      and the protocol's own `x-board-filename` header, which no form can
//      send; and nothing the browser sends can make it write as anyone but
//      the signed-in person: the protocol's profile and narrowing headers
//      are not forwarded. `/b` is an API prefix only: the app's own pages
//      for a board live under `/boards`.
//
//      A PAGE SOMEONE ATTACHED (an HTML file, most often made by an agent) is a download like any file,
//      but the app may also show it: `GET /b/<board>/attachments/<id>?view=page`, answered only to a
//      frame and only for HTML, under a policy of its own (PAGE_HEADERS). The page runs its own inline
//      scripts on no origin at all: it reads no cookie, calls nothing here and loads nothing from
//      elsewhere. That it cannot move its frame to another site either, and carry what it shows along,
//      is the APP's policy: `frame-src 'self'` in pages/_headers.
//
//   3. NEVER ANSWER A MISSING BUNDLE WITH THE SHELL. Pages answers a miss by
//      falling through to index.html -- HTTP 200, text/html. For a page route
//      that is the SPA behaviour we want; for a JavaScript bundle it is HTML
//      handed to a JS parser (a SyntaxError at `<`, and a blank app). A miss
//      under `/assets/` -- a tab still running the build a later deploy
//      replaced -- is an honest 404.
//
//   4. SERVE THE APP. The build is ONE index.html for every route (a single
//      page app: apps/client/src/main.tsx routes in the browser), so anything
//      ASSETS does not have is answered with index.html AT THE REQUESTED URL
//      -- no redirect, which would destroy the deep link (`/c/<id>`).
//
//   5. OPEN A POD. Every pod hostname (`dev-{user}.<zone>` and its port
//      names) is behind the same sign-in, enforced by the host's ingress
//      asking gateway before every request; a browser without THAT host's
//      `__Host-cn_pod` cookie lands on `GET /auth/pod?next=<the pod URL>` here.
//      Gated like any route (no session: `/login`, with this URL as `next`).
//      With one, this worker asks gateway `POST /auth/pod-ticket {host, bind}` with
//      the session's bearer (`bind`: the digest of the nonce the gateway set as a cookie
//      on the pod host, passed in `?bind=`; a missing or malformed one is a 400) -- a single-use,
//      60-second ticket bound to that host, this person and that browser -- and 302s the browser to
//      `https://<host>/.cn/auth/callback?ticket=...&next=<path>`, where
//      gateway turns the ticket into a cookie for that host alone. `next` must
//      be an https URL of a host under POD_ZONE (a Pages variable; default:
//      API_ORIGIN's host minus its first label, `api.example.com` ->
//      `example.com`) and never this app's own host. The session token goes
//      to gateway and nowhere else: a pod host sees a ticket it cannot reuse
//.
//
//   7. CONNECTED SERVICES. gateway's `/connect` (src/connect.js there) is
//      the person's own: `GET /connect`, `POST /connect`, `DELETE /connect/:name` and
//      `POST /connect/:name/start` are forwarded with the session's bearer
//      exactly like `/w/*` (401 without a session; a write is this origin's
//      own JSON; a start's body is replaced by `{}`). `GET
//      /connect/:name/start` is this worker's own route so the app can use a
//      plain link: gated like any page, it POSTs gateway's start with the
//      bearer and an empty body (what a connection covers is chosen at the
//      service, never here) and 302s the browser to the consent URL gateway
//      returned; a refusal is a 302 to
//      `/you/connectors?connect_error=<code>`. The CALLBACK: the service sends the
//      browser back to GATEWAY'S origin
//      (`https://api.<zone>/connect/<name>/callback`, the one redirect URI
//      of gateway's client document), which takes nothing and 302s to this
//      app's `GET /connect/<name>/callback?code&state`. THIS route is gated
//      like a page, calls gateway's `POST /connect/<name>/callback` with the
//      session's bearer (gateway completes the connection only for the person
//      who started it) and 302s to `/you/connectors?connected=<name>` or
//      `?connect_error=<code>`: only the path `/you/connectors` of gateway's answer
//      is followed. The client document (`/connect/<name>/client.json`, whose
//      URL is the client id the service fetches) is gateway's origin and a
//      404 here.
//
//      THE INTEGRATIONS (`/integrations/:name/...`, gateway `src/integrations.js`): what a person reads
//      and changes at an outside system with that connection. Forwarded exactly like `/w/*`, for the
//      app's own gateway only. So is what a person does at the tools server the gateway's host runs
//      (`/tools/...`, gateway `src/tools-person.js`): answering an agent, finishing a sign-in to a service,
//      and the sites their agents may reach for an hour (`/addresses`).
//
//   8. A BOARD'S OWN FRONTEND. Anybody may build a page for a board on their
//      own address (gateway `src/frontends.js`). It signs a person in through
//      THIS app: it sends the browser to `GET /auth/board?board&origin&next`,
//      gated like any page. With a session this worker asks gateway whether
//      that origin is a frontend of that board and what it may do, and answers
//      the ONE page it writes itself: no script, no resource, a form. `POST
//      /auth/board` (this origin's own form and nothing else) has gateway mint
//      a single-use, 60-second ticket for that origin and 303s the browser to
//      `<origin>/auth/callback?ticket&board&next`. The session's token goes
//      to gateway and nowhere else: the frontend's own server exchanges the
//      ticket for a token of that one board, under the ceiling the page showed.
//
//   9. MORE THAN ONE GATEWAY. A person who is in two teams has a sign-in on each team's gateway. The app's
//      own gateway (API_ORIGIN) is "home": every route above is home's, unprefixed, with the one cookie
//      `__Host-cn_session`. The gateways listed in the GATEWAYS variable (a JSON array of
//      `{id, label, origin}`; the operator's choice, never the visitor's, so this worker is not a proxy
//      to any address) are reached under `/g/<id>`: `/g/<id>/b/...` (the boards), `/g/<id>/w/...` (a
//      workspace, its socket included) and `/g/<id>/auth/{config,whoami,logout}`, each with the token
//      of THAT gateway in its own cookie `__Host-cn_session_<id>` and never any other. A token is read
//      from one cookie and sent to the one origin that cookie belongs to; a redirect is never followed
//      (`redirect: "manual"` everywhere), so an answer cannot carry a token on to another origin.
//      Signing in to an extra gateway is the same redirect flow as home's (job 0), picked with
//      `GET /auth/github/start?gateway=<id>` and remembered for the callback in `__Host-cn_signin_gw`:
//      the callback GitHub returns to is this app's one path, so the extra gateway's `appOrigin` is this
//      app's origin. It needs the home session first. `GET /auth/gateways` (home session only) lists
//      `{id, label, home, signedIn}`. Pods, a board's own frontend and connected services stay home's.
//
// Dependencies: none. Web platform APIs only (Request, Response, Headers,
// URL, fetch), which is also what lets tests/app-worker.test.ts EXECUTE this
// file under Node against a stubbed ASSETS binding and a stubbed fetch.

// STAMPED AT PUBLISH: deploy.yml replaces the placeholder with the
// replica's `defaultApiOrigin` (replica.json). Unstamped (this
// source file, a fork that publishes it as is) it stays the placeholder and the
// gateway is derived from the host instead (`app.<zone>` -> `api.<zone>`).
const BUILT_API_ORIGIN: string = "__API_ORIGIN__";

/** What Pages gives this worker: the build's files, and the project's variables. */
interface Env {
  readonly ASSETS: { fetch(request: Request): Response | Promise<Response> };
  readonly API_ORIGIN?: string;
  readonly GATEWAY_LABEL?: string;
  readonly GATEWAYS?: string;
  readonly GATEWAY_EDGE_SECRET?: string;
  readonly POD_ZONE?: string;
}

/** A gateway this app serves: home has the id "", and each has a session cookie of its own. */
interface Gateway {
  readonly id: string;
  readonly label: string;
  readonly origin: string;
  readonly cookie: string;
}
/** Home first. */
type Gateways = readonly [Gateway, ...Gateway[]];

/** The HttpOnly cookie that holds the gateway token. */
const SESSION_COOKIE = "__Host-cn_session";
/** A gateway token: `cbt_` and URL-safe characters. Anything else in the cookie is no session. */
const TOKEN_SHAPE = /^cbt_[A-Za-z0-9_-]{16,128}$/;
/** Better Auth's cookies (its state, its short session): the only cookies sent to gateway's sign-in routes. */
const BA_COOKIE = /^__Host-better-auth\./;
/**
 * The sign-in's own cookie: set when it starts, compared with the `n` its finish URL carries, so a finish is
 * only ever the end of the sign-in this browser began (a Better Auth session handed to it by anyone else
 * does not finish). `__Host-` like the rest: only this host can set it.
 */
const NONCE_COOKIE = "__Host-cn_signin";
const NONCE_SHAPE = /^[a-f0-9]{32}$/;
/** Which gateway a sign-in began at (set at the start, read at the callback and the finish): an extra gateway's id. */
const GATEWAY_COOKIE = "__Host-cn_signin_gw";
/** Extra gateways live under `/g/<id>`; an id is lower case letters, digits and dashes. */
const GATEWAY_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const GATEWAYS_PATH = "/auth/gateways";
const CALLBACK_PATH = "/auth/callback/github";
const START_PATH = "/auth/github/start";
/** gateway's side of the redirect flow (Better Auth, apps/gateway/src/auth/web-auth.ts). */
const UPSTREAM_START = "/auth/sign-in/social";
const UPSTREAM_CALLBACK = "/auth/callback/github";
const UPSTREAM_SESSION = "/auth/session";
/** Where the callback lands: the session cookie is minted here, from Better Auth's short session. */
const FINISH_PATH = "/auth/finish";
/** The app's login route. Never gated; where a gated route redirects. */
const LOGIN_PATH = "/login";
/** gateway's identity read: 200 with the principal, 401 without one. */
const SESSION_PROBE = "/auth/whoami";
/** How long one token's verdict is trusted before it is re-asked. */
const SESSION_TTL_MS = 60_000;
/** Verdicts kept at most (an isolate is short-lived; this bounds a flood of junk cookies). */
const SESSION_CACHE_MAX = 1000;
/** When the mint names no expiry, the cookie lives this long (gateway's default token TTL). */
const DEFAULT_SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
/** Opening a pod (job 6): this worker's route, gateway's ticket mint, and the pod host's callback. */
const POD_SIGNIN_PATH = "/auth/pod";
const POD_TICKET_PATH = "/auth/pod-ticket";
/** Signing in to the tools server this gateway's host runs (job 9): this worker's route, and gateway's answer to it. */
const TOOLS_SIGNIN_PATH = "/auth/tools";
const TOOLS_AUTHORIZE_PATH = "/sign-in/authorize";
/** Signing in to a board's own frontend (job 8): this worker's page, and where the frontend takes the ticket. */
const BOARD_SIGNIN_PATH = "/auth/board";
const FRONTEND_CALLBACK_PATH = "/auth/callback";
const BOARD_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A frontend ticket: `cft_` and URL-safe characters. Anything else from gateway is not forwarded. */
const FRONTEND_TICKET_SHAPE = /^cft_[A-Za-z0-9_-]{20,200}$/;
const POD_CALLBACK_PATH = "/.cn/auth/callback";
/** The digest gateway's pod gate puts in the sign-in address (`bind=`): a SHA-256 in hex. */
const POD_BIND_SHAPE = /^[a-f0-9]{64}$/;
/** A pod ticket: `cpt_` and URL-safe characters. Anything else from gateway is not forwarded. */
const TICKET_SHAPE = /^cpt_[A-Za-z0-9_-]{16,128}$/;

/** Connected services (job 7): the prefix, a service name's shape (gateway's CONNECT_NAME_RE), where the app shows the outcome. */
/** Gateway's end-all of a person's sign-ins through other pages' frontends: asked by logout, never forwarded. */
const FRONTEND_SESSIONS_PATH = "/x/frontend-sessions";
const CONNECT_PREFIX = "/connect";
const CONNECT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONNECTORS_PATH = "/you/connectors";

// The `/auth/*` paths this origin forwards, and whether each carries the token. `bearer: "optional"` sends
// the session's token when there is one, and a refusal of it does not end the session: the sign-in page asks
// without one, and a signed-in page asks with it for what only a signed-in person is told.
const AUTH_ROUTES: Readonly<
  Record<string, { bearer: boolean | "optional"; clears?: boolean }>
> = {
  "GET /auth/config": { bearer: "optional" },
  "GET /auth/whoami": { bearer: true },
  "GET /auth/teams": { bearer: true },
  "POST /auth/logout": { bearer: true, clears: true },
};

/** A path with runs of slashes collapsed and no trailing slash (the root stays `/`). */
function canonicalPath(pathname: string): string {
  return pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + "/");
}
function isWorkspacePath(pathname: string): boolean {
  return matchesPrefix(pathname, "/w");
}
function isBoardPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/b");
}
function isIntegrationsPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/integrations");
}
/** What a person does at the tools server the gateway's host runs (gateway `src/tools-person.js`), with their session. */
function isToolsPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/tools");
}
/** The sites a person lets their own agents reach for an hour (gateway `src/connect/addresses.ts`). */
function isAddressesPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/addresses");
}
/** Whether gateway answers it: every other path is the app's own. */
function isApiPath(pathname: string): boolean {
  return [
    isWorkspacePath,
    isBoardPath,
    isAuthPath,
    isConnectPath,
    isIntegrationsPath,
    isAddressesPath,
    isToolsPath,
  ].some((is) => is(pathname));
}
function isAuthPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/auth");
}
function isConnectPath(pathname: string): boolean {
  return matchesPrefix(pathname, CONNECT_PREFIX);
}
function isLoginRoute(pathname: string): boolean {
  return pathname === LOGIN_PATH || pathname === LOGIN_PATH + "/";
}

// The build's one asset namespace, which a miss must never fall through from:
// `vite build` writes every bundle, stylesheet and imported file under
// `/assets/` with a content hash in its name (apps/client/vite.config.ts).
function isBuildAsset(pathname: string): boolean {
  return pathname.startsWith("/assets/");
}

type JsonObject = Readonly<Record<string, unknown>>;

/** An answer's JSON object; an empty one when it is anything else. */
async function jsonOf(answer: Response): Promise<JsonObject> {
  const body: unknown = await answer.json().catch(() => null);
  return body && typeof body === "object" ? (body as JsonObject) : {};
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * What a gateway refusal says, in either shape gateway answers: a board's `{error: {code, message}}` or its
 * own routes' `{error, code, detail}`. A code that is not a plain one is "", never forwarded into a URL.
 */
function refusalOf(body: JsonObject): { code: string; message: string } {
  const { code, message } =
    body.error && typeof body.error === "object"
      ? (body.error as JsonObject)
      : { code: body.code, message: body.detail };
  return {
    code: /^[a-z_]{1,40}$/.test(text(code)) ? text(code) : "",
    message: text(message),
  };
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({ error: message, code, detail: message }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...extraHeaders,
      },
    },
  );
}

/** A gateway's refusal as this worker's own: a 403 for a no (and a 404 for one, where `notFound` keeps it), a 502 for a failure. */
async function refusedBy(
  upstream: Response,
  fallback: string,
  notFound = false,
): Promise<Response> {
  const { code, message } = refusalOf(await jsonOf(upstream));
  const no = upstream.status >= 400 && upstream.status < 500;
  const status = !no ? 502 : notFound && upstream.status === 404 ? 404 : 403;
  return jsonError(
    status,
    code || fallback,
    message || "gateway answered HTTP " + upstream.status + ".",
  );
}

function assetNotFound(pathname: string): Response {
  return jsonError(
    404,
    "not_found",
    "No such published asset: " +
      pathname +
      ". The build that shipped it was replaced by a later deploy; reload the app.",
  );
}

// App HTML is session-gated and must never be stored in a browser cache.
function protectedPage(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Fetch from ASSETS, converting the shell fallthrough into an honest 404 for
// the asset namespaces.
async function assetOrNotFound(
  request: Request,
  pathname: string,
  env: Env,
): Promise<Response> {
  const res = await env.ASSETS.fetch(request);
  if (!isBuildAsset(pathname)) return res;
  if (res.status === 404) return assetNotFound(pathname);
  const type = res.headers.get("content-type") || "";
  if (type.startsWith("text/html")) return assetNotFound(pathname);
  return res;
}

// API_ORIGIN is scheme://host[:port] and nothing else. A value with a
// path would be silently discarded by URL resolution, so a misconfiguration
// is a loud 500 rather than a proxy to the wrong place.
// It is deliberately NOT called GATEWAY_ORIGIN: a Pages variable of that name
// may linger from an earlier service.
function gatewayOrigin(env: Env, host: string): string {
  const raw =
    (env.API_ORIGIN ?? "").trim() ||
    (BUILT_API_ORIGIN.startsWith("http") ? BUILT_API_ORIGIN : "");
  if (raw === "") {
    // No setting: the conventional `app.<zone>` -> `api.<zone>`. Anything else
    // is a loud 500, never a guess and never someone else's gateway.
    const m = /^app\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(host);
    if (!m?.[1])
      throw new Error(
        "API_ORIGIN is not set and " + host + " is not app.<zone>",
      );
    return "https://api." + m[1].toLowerCase();
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("API_ORIGIN is not a URL: " + raw);
  }
  if (
    !/^https?:$/.test(parsed.protocol) ||
    parsed.origin !== raw.replace(/\/$/, "")
  ) {
    throw new Error(
      "API_ORIGIN must be scheme://host[:port] with no path: " + raw,
    );
  }
  return parsed.origin;
}

function cookieValue(request: Request, name: string): string {
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=").trim();
  }
  return "";
}

/** The token in the session cookie, or "" -- never trusted beyond its shape. */
function sessionToken(request: Request, cookie = SESSION_COOKIE): string {
  const v = cookieValue(request, cookie);
  return TOKEN_SHAPE.test(v) ? v : "";
}

function sessionCookie(token: string, maxAgeS: number, cookie: string): string {
  return (
    cookie +
    "=" +
    token +
    "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" +
    maxAgeS
  );
}
/** The Set-Cookie that ends one gateway's session cookie (home's by default); no other gateway's is touched. */
const clearSession = (cookie = SESSION_COOKIE): string =>
  cookie + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
const CLEAR_SESSION = clearSession();

/**
 * The gateways this app serves, home first: `{id, label, origin, cookie}`. Home is API_ORIGIN (id "", the
 * unprefixed routes). The others are the GATEWAYS variable's: a JSON array of `{id, label, origin}`, each
 * origin `scheme://host[:port]` like API_ORIGIN and none the same as another's. A bad entry is a loud
 * error (a 500 at the first request), never a gateway quietly left out or a guess.
 */
function gatewayList(env: Env, host: string): Gateways {
  const label = (v: unknown, fallback: string): string =>
    text(v)
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, 60) || fallback;
  const origin = gatewayOrigin(env, host);
  const out: [Gateway, ...Gateway[]] = [
    {
      id: "",
      label: label(env.GATEWAY_LABEL, new URL(origin).host),
      origin,
      cookie: SESSION_COOKIE,
    },
  ];
  const raw = (env.GATEWAYS ?? "").trim();
  if (!raw) return out;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new Error("GATEWAYS is not JSON: an array of {id, label, origin}");
  }
  if (!Array.isArray(list))
    throw new Error("GATEWAYS must be an array of {id, label, origin}");
  for (const entry of list as unknown[]) {
    const g = (entry ?? {}) as JsonObject;
    const id = text(g.id);
    const at = text(g.origin);
    if (!GATEWAY_ID.test(id))
      throw new Error(
        "GATEWAYS: an id is lower case letters, digits and dashes: " +
          JSON.stringify(id),
      );
    if (out.some((x) => x.id === id))
      throw new Error("GATEWAYS: two gateways are called " + id);
    let parsed: URL;
    try {
      parsed = new URL(at);
    } catch {
      throw new Error("GATEWAYS: " + id + " has no origin (https://host)");
    }
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.origin !== at.replace(/\/$/, "")
    ) {
      throw new Error(
        "GATEWAYS: " +
          id +
          " origin must be scheme://host[:port] with no path: " +
          at,
      );
    }
    if (out.some((x) => x.origin === parsed.origin))
      throw new Error("GATEWAYS: " + parsed.origin + " is listed twice");
    out.push({
      id,
      label: label(g.label, id),
      origin: parsed.origin,
      cookie: SESSION_COOKIE + "_" + id,
    });
  }
  return out;
}

// The headers sent upstream: only what gateway reads. The browser's Cookie
// (the session itself) and any Authorization it sent
// never cross; the token travels as the bearer this worker sets.
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
function upstreamHeaders(request: Request, url: URL, token: string): Headers {
  const headers = new Headers();
  for (const name of ["accept", "content-type", "user-agent"]) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  // A write's idempotency key (a run started from a channel carries one, so a retry after an
  // answer that never came is the same request): not a credential, and only of a plain shape.
  const key = request.headers.get("idempotency-key");
  if (key && IDEMPOTENCY_KEY.test(key)) headers.set("idempotency-key", key);
  if (token) headers.set("authorization", "Bearer " + token);
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  return headers;
}

// token -> { ok, until }. Module-level: one map per isolate. Keyed on the
// token, so a sign-out (the cookie is cleared) or a fresh sign-in (a new
// token) is a new key and never a stale hit; the one thing this tolerates is
// a token revoked elsewhere staying good here for at most SESSION_TTL_MS.
const sessionCache = new Map<string, { ok: boolean; until: number }>();

/**
 * Is this token live? Asks gateway once per token per SESSION_TTL_MS. A
 * request with no token has no session and costs no round trip. Throws on a
 * server that cannot be asked (network error, an answer other than 200/401)
 * so the caller answers 502 rather than "not signed in".
 */
async function hasSession(
  request: Request,
  url: URL,
  origin: string,
  token: string,
): Promise<boolean> {
  if (!token) return false;
  const now = Date.now();
  const cached = sessionCache.get(token);
  if (cached && cached.until > now) return cached.ok;
  const headers = upstreamHeaders(request, url, token);
  headers.set("accept", "application/json");
  const res = await fetch(new URL(SESSION_PROBE, origin).toString(), {
    method: "GET",
    headers,
    redirect: "manual",
  });
  if (res.status !== 200 && res.status !== 401)
    throw new Error("the session probe answered HTTP " + res.status);
  const ok = res.status === 200;
  const oldest = sessionCache.keys().next().value;
  if (oldest !== undefined && sessionCache.size >= SESSION_CACHE_MAX)
    sessionCache.delete(oldest);
  sessionCache.set(token, { ok, until: now + SESSION_TTL_MS });
  return ok;
}

/** 302 to the login route, remembering where the visitor was going (a same-origin path only). */
function redirectToLogin(url: URL, clear: boolean): Response {
  const to = new URL(LOGIN_PATH, url.origin);
  // Only a path this origin can follow: `//host/x` or a backslash is never remembered.
  const next = safeNextPath(url.pathname + url.search);
  if (next !== "/") to.searchParams.set("next", next);
  return new Response(null, {
    status: 302,
    headers: {
      location: to.pathname + to.search,
      "cache-control": "no-store",
      ...(clear ? { "set-cookie": CLEAR_SESSION } : {}),
    },
  });
}

function unavailable(e: unknown): Response {
  return jsonError(
    502,
    "gateway_unavailable",
    "Could not reach the coordination server: " +
      (e instanceof Error ? e.message : String(e)),
  );
}

/** The session a page of this worker needs: its token, or the answer that sends the visitor to sign in and back to `back`. */
async function pageSession(
  request: Request,
  url: URL,
  origin: string,
  back = url,
): Promise<string | Response> {
  const token = sessionToken(request);
  try {
    return (await hasSession(request, url, origin, token))
      ? token
      : redirectToLogin(back, !!token);
  } catch (e) {
    return unavailable(e);
  }
}

/** A call of this worker's own to gateway, as the signed-in person. */
function gatewayCall(
  origin: string,
  path: string,
  token: string,
  method = "GET",
  body?: unknown,
): Promise<Response> {
  return fetch(new URL(path, origin).toString(), {
    method,
    headers: {
      authorization: "Bearer " + token,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? null : JSON.stringify(body),
    redirect: "manual",
  });
}

/** Gateway no longer knows this token: the session is over, and the visitor signs in again. */
function sessionOver(token: string, back: URL): Response {
  sessionCache.delete(token);
  return redirectToLogin(back, true);
}

/**
 * A state-changing request must be this origin's own JSON. A browser always
 * sends `Origin` on a cross-origin POST, and a form can only send
 * urlencoded, multipart or text/plain bodies -- so the two checks together
 * refuse a form posted from another host of the zone that the Lax cookie
 * would otherwise ride along with. A request with no `Origin` is refused too.
 */
function refuseForeignWrite(request: Request, url: URL): Response | null {
  if (request.method === "GET" || request.method === "HEAD") return null;
  // This origin's own, and PRESENT: a browser sets `Origin` on every cross-origin write and on every
  // same-origin one made by script, so a write that names none was not made by this app's page (as the
  // socket and the board upload already require).
  if (request.headers.get("origin") !== url.origin)
    return jsonError(403, "foreign_origin", "Writes come from this app only.");
  const type = (request.headers.get("content-type") || "")
    .replace(/;.*/s, "")
    .trim()
    .toLowerCase();
  if (request.body !== null && type !== "application/json")
    return jsonError(415, "json_only", "Request bodies are JSON.");
  return null;
}

/**
 * A write's body, piped and not buffered. `duplex` is what a streaming body needs under the
 * WHATWG fetch in Node (where the tests run); Workers ignores the key.
 */
function pipedBody(request: Request): RequestInit & { duplex?: "half" } {
  if (
    request.method === "GET" ||
    request.method === "HEAD" ||
    request.body === null
  )
    return {};
  return { body: request.body, duplex: "half" };
}

async function forward(
  request: Request,
  url: URL,
  origin: string,
  token: string,
  body?: string,
): Promise<Response> {
  const target = new URL(url.pathname + url.search, origin);
  return fetch(target.toString(), {
    method: request.method,
    headers: upstreamHeaders(request, url, token),
    redirect: "manual",
    ...(body === undefined ? pipedBody(request) : { body }),
  });
}

/** Re-wrap an upstream answer with mutable headers; the BODY is the upstream stream itself. */
function relay(
  upstream: Response,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers(upstream.headers);
  // A cookie is this worker's to set (`extraHeaders`), never the gateway's to plant on this origin.
  headers.delete("set-cookie");
  headers.set("cache-control", "no-store");
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/** A path of the origin it is used on: one leading slash, and nothing a browser would read as another host. */
const isLocalPath = (s: string): boolean =>
  s.startsWith("/") &&
  !s.startsWith("//") &&
  !s.includes("\\") &&
  !/\p{Cc}/u.test(s);

/** A same-origin path to return to after sign-in, or "/" -- never an open redirect. */
function safeNextPath(next: string): string {
  if (!isLocalPath(next)) return "/";
  const path = next.replace(/\?.*/s, "");
  if (
    next === LOGIN_PATH ||
    next.startsWith(LOGIN_PATH + "/") ||
    next.startsWith(LOGIN_PATH + "?")
  )
    return "/";
  // The /auth routes that are PAGES to come back to: a pod (job 6), a board's frontend (job 8), the tools server (job 9).
  if (
    isAuthPath(path) &&
    ![POD_SIGNIN_PATH, BOARD_SIGNIN_PATH, TOOLS_SIGNIN_PATH].includes(path)
  )
    return "/";
  // Under /connect only the start link is a navigation to come back to (job 7).
  if (isConnectPath(path) && !/^\/connect\/[^/]+\/start$/.test(path))
    return "/";
  return next;
}

/** The zone pod hostnames live under: POD_ZONE, else API_ORIGIN's host minus its first label. */
function podZone(env: Env, origin: string): string {
  const explicit = (env.POD_ZONE ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (explicit) return explicit;
  return new URL(origin).hostname.toLowerCase().split(".").slice(1).join(".");
}

/** The pod host an `https://` URL names under `zone` -- never this app's own host, never a port -- or "". */
function podHostOf(next: string, zone: string, selfHost: string): string {
  let u: URL;
  try {
    u = new URL(next);
  } catch {
    return "";
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password)
    return "";
  const h = u.hostname.toLowerCase();
  if (
    !zone ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      h,
    )
  )
    return "";
  // Strictly below the zone: the zone itself is no pod.
  if (!h.endsWith("." + zone)) return "";
  if (h === selfHost.toLowerCase()) return "";
  return h;
}

// Job 6: a signed-in person opens a pod. The session's token reaches gateway
// (as every /w/* call does) and nothing else: what the pod host receives is a
// ticket it can spend exactly once, within a minute, for that host alone.
async function podSignIn(
  request: Request,
  url: URL,
  origin: string,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  const token = await pageSession(request, url, origin);
  if (typeof token !== "string") return token;
  const zone = podZone(env, origin);
  const next = url.searchParams.get("next") || "";
  const host = podHostOf(next, zone, url.hostname);
  if (!host)
    return jsonError(
      400,
      "bad_next",
      "?next must be the https URL of a pod under " +
        (zone || "the pod zone") +
        ".",
    );
  // `bind` is the digest of the nonce cookie the pod host holds for this sign-in, which gateway's redirect to
  // this route carried: the ticket then opens only in the browser that holds the cookie.
  const bind = url.searchParams.get("bind") || "";
  if (!POD_BIND_SHAPE.test(bind))
    return jsonError(
      400,
      "bad_bind",
      "?bind is the digest the pod's sign-in carries.",
    );
  const upstream = await gatewayCall(origin, POD_TICKET_PATH, token, "POST", {
    host,
    bind,
  });
  if (upstream.status === 401) return sessionOver(token, url);
  if (upstream.status !== 201) return refusedBy(upstream, "ticket_refused");
  const ticket = text((await jsonOf(upstream)).ticket);
  if (!TICKET_SHAPE.test(ticket))
    return jsonError(502, "bad_ticket", "gateway minted no usable pod ticket.");
  const target = new URL(next);
  const to = new URL(POD_CALLBACK_PATH, "https://" + host);
  to.searchParams.set("ticket", ticket);
  to.searchParams.set("next", target.pathname + target.search);
  return new Response(null, {
    status: 302,
    headers: { location: to.toString(), "cache-control": "no-store" },
  });
}

/**
 * `GET /auth/tools?<an OpenID Connect authorization request>`: the tools server of this gateway's host signs a person
 * in here (job 9). Gateway holds the request against the one client it knows and says where the browser goes.
 */
async function toolsSignIn(
  request: Request,
  url: URL,
  origin: string,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  const token = await pageSession(request, url, origin);
  if (typeof token !== "string") return token;
  const upstream = await gatewayCall(
    origin,
    TOOLS_AUTHORIZE_PATH,
    token,
    "POST",
    Object.fromEntries(url.searchParams),
  );
  if (upstream.status === 401) return sessionOver(token, url);
  const body = await jsonOf(upstream);
  const location = text(body.location);
  if (upstream.status !== 200 || !location) {
    const { code, message } = refusalOf(body);
    return jsonError(
      upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502,
      code || "sign_in_refused",
      message ||
        "gateway answered HTTP " + upstream.status + " to the sign-in.",
    );
  }
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** `https://host[:port]` exactly (plain http for this machine only), or "". */
function frontendOriginOf(value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "";
  }
  if (u.origin !== value) return "";
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return "";
  return u.origin;
}

/** A path on the frontend to land on after its sign-in, or "/". */
function frontendNextPath(next: string): string {
  return isLocalPath(next) && next.length <= 2000 ? next : "/";
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);

/** `dev/=read,post;ci/=read` as lines a person reads. */
function ceilingLines(can: string): string[] {
  return can
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const at = e.indexOf("=");
      const pattern = at < 0 ? e : e.slice(0, at);
      const list = at < 0 ? "" : e.slice(at + 1);
      const where =
        pattern === "*"
          ? "Every channel"
          : pattern.endsWith("/")
            ? "Channels under " + pattern
            : "The channel " + pattern;
      const what =
        list === "all"
          ? "everything you may do there"
          : list.split(",").join(", ") || "nothing";
      return where + ": " + what;
    });
}

/** The one page this worker writes itself: a person agrees before a frontend may act for them. */
function consentPage({
  board,
  frontend,
  can,
  next,
}: {
  board: string;
  frontend: string;
  can: string;
  next: string;
}): Response {
  const host = new URL(frontend).host;
  const field = (name: string, value: string): string =>
    '<input type="hidden" name="' +
    name +
    '" value="' +
    escapeHtml(value) +
    '">';
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>Sign in to " +
    escapeHtml(host) +
    "</title>" +
    "<style>:root{color-scheme:light dark}body{font:16px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:0;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}" +
    "main{max-width:34rem;border:1px solid;padding:24px}h1{font-size:1.1rem;margin:0 0 16px;text-transform:uppercase;letter-spacing:.04em}" +
    "ul{padding-left:1.2rem}.row{display:flex;gap:12px;margin-top:24px;flex-wrap:wrap}button,a.btn{font:inherit;padding:10px 16px;border:1px solid;background:none;color:inherit;text-decoration:none;cursor:pointer;min-width:9rem;text-align:center}" +
    "button{font-weight:700}code{word-break:break-all}</style></head><body><main>" +
    "<h1>Sign in to " +
    escapeHtml(host) +
    "</h1>" +
    "<p><code>" +
    escapeHtml(frontend) +
    "</code> is a page for the board <code>" +
    escapeHtml(board) +
    "</code>. If you continue, it can act for you on that board and nowhere else:</p>" +
    "<ul>" +
    ceilingLines(can)
      .map((l) => "<li>" + escapeHtml(l) + "</li>")
      .join("") +
    "</ul>" +
    "<p>It never does more than you may do yourself. What you write there is marked as written through it, and it cannot answer your agents' permission requests.</p>" +
    '<form method="post" action="' +
    BOARD_SIGNIN_PATH +
    '">' +
    field("board", board) +
    field("origin", frontend) +
    field("next", next) +
    '<div class="row"><button type="submit">Continue</button><a class="btn" href="/">Cancel</a></div></form></main></body></html>';
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      // No script, no resource of any kind; the form may post here and be sent on to the frontend.
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " +
        frontend,
    },
  });
}

// Job 8: a signed-in person signs in to a board's own frontend. GET shows what the frontend
// may do and asks; POST (this origin's own form) has gateway mint a ticket for that origin
// and sends the browser there with it. The session's token goes to gateway only: the
// frontend receives a ticket it can spend once, within a minute, for a token of its board.
async function boardSignIn(
  request: Request,
  url: URL,
  origin: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST")
    return jsonError(405, "method_not_allowed", "GET or POST.");
  let p = url.searchParams;
  if (request.method === "POST") {
    // A form of this page and nothing else: a browser states where a POST comes from.
    if (request.headers.get("origin") !== url.origin)
      return jsonError(
        403,
        "foreign_origin",
        "Writes come from this app only.",
      );
    if (
      !(request.headers.get("content-type") || "")
        .toLowerCase()
        .startsWith("application/x-www-form-urlencoded")
    )
      return jsonError(415, "bad_content_type", "The sign-in form posts here.");
    // The form's fields, read the way a query is (the same encoding).
    p = new URL(
      "https://form.invalid/?" + (await request.text()).slice(0, 8192),
    ).searchParams;
  }
  const board = p.get("board") || "";
  const frontend = frontendOriginOf(p.get("origin") || "");
  const next = frontendNextPath(p.get("next") || "/");
  if (!BOARD_NAME.test(board))
    return jsonError(400, "bad_board", "?board names the board.");
  if (!frontend)
    return jsonError(
      400,
      "bad_origin",
      "?origin is the frontend's address, like https://board.example.org.",
    );
  // Where a sign-in comes back to: the same question, as a GET.
  const here = new URL(BOARD_SIGNIN_PATH, url.origin);
  here.searchParams.set("board", board);
  here.searchParams.set("origin", frontend);
  here.searchParams.set("next", next);
  const token = await pageSession(request, url, origin, here);
  if (typeof token !== "string") return token;
  const base = "/b/" + board + "/x/frontends";
  if (request.method === "GET") {
    const found = await gatewayCall(
      origin,
      base + "?origin=" + encodeURIComponent(frontend),
      token,
    );
    if (found.status === 401) return sessionOver(token, here);
    if (found.status !== 200) return refusedBy(found, "frontend_refused", true);
    const described = ((await jsonOf(found)).frontend ?? {}) as JsonObject;
    const can = text(described.can);
    if (!can || described.origin !== frontend)
      return jsonError(
        502,
        "bad_frontend",
        "gateway described no such frontend.",
      );
    return consentPage({ board, frontend, can, next });
  }
  const minted = await gatewayCall(origin, base + "/ticket", token, "POST", {
    origin: frontend,
  });
  if (minted.status === 401) return sessionOver(token, here);
  if (minted.status !== 201) return refusedBy(minted, "ticket_refused", true);
  const body = await jsonOf(minted);
  const ticket = text(body.ticket);
  if (!FRONTEND_TICKET_SHAPE.test(ticket) || body.origin !== frontend)
    return jsonError(502, "bad_ticket", "gateway minted no usable ticket.");
  const to = new URL(FRONTEND_CALLBACK_PATH, frontend);
  to.searchParams.set("ticket", ticket);
  to.searchParams.set("board", board);
  to.searchParams.set("next", next);
  return new Response(null, {
    status: 303,
    headers: {
      location: to.toString(),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** The name of a cookie, or of a Set-Cookie line. */
const cookieName = (line: string): string => line.replace(/=.*/s, "");

/** The Better Auth cookies of a request, as one Cookie header value ("" when it has none). */
function baCookies(request: Request): string {
  const parts = (request.headers.get("cookie") || "")
    .split(";")
    .map((p) => p.trim());
  return parts.filter((p) => BA_COOKIE.test(cookieName(p))).join("; ");
}

/** Set-Cookie lines that expire every Better Auth cookie this request carried, and the sign-in's nonce. */
function clearBaCookies(request: Request): string[] {
  const names = (request.headers.get("cookie") || "")
    .split(";")
    .map((p) => cookieName(p.trim()))
    .filter(
      (n) => BA_COOKIE.test(n) || n === NONCE_COOKIE || n === GATEWAY_COOKIE,
    );
  return names.map(
    (n) => n + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
  );
}

/** The Set-Cookie lines of an upstream answer that are Better Auth's, and no others. */
function baSetCookies(upstream: Response): string[] {
  return upstream.headers
    .getSetCookie()
    .filter((c) => BA_COOKIE.test(cookieName(c)));
}

/** 302 back to the login screen with a short reason code the screen words (never GitHub's or Better Auth's message verbatim). */
function loginFailure(
  reason: string,
  request: Request,
  gw?: Gateway,
): Response {
  // A failure to add another gateway is told where the person already is (they have a session): Settings.
  const where = gw?.id
    ? CONNECTORS_PATH +
      "?gateway_error=" +
      encodeURIComponent(reason) +
      "&gateway=" +
      encodeURIComponent(gw.id)
    : LOGIN_PATH + "?error=" + encodeURIComponent(reason);
  const headers = new Headers({ location: where, "cache-control": "no-store" });
  for (const c of clearBaCookies(request)) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

// Better Auth's `?error=` codes (and gateway's own), worded by the login screen as these.
function loginReason(code: string): string {
  // Better Auth lower-cases the code it puts in a redirect.
  const c = code.toLowerCase();
  if (c === "org_membership_required" || c === "access_required")
    return "access_required";
  if (c === "access_denied") return "denied";
  if (
    c === "state_mismatch" ||
    c === "please_restart_the_process" ||
    c === "invalid_state"
  )
    return "state";
  if (c === "oauth_code_verification_failed") return "bad_code";
  return "failed";
}

/** The gateway a sign-in is for: the one the start named, then the one its cookie remembered; home when neither. null: not one of ours. */
function signInGateway(gateways: Gateways, id: string): Gateway | null {
  if (!id) return gateways[0];
  return gateways.find((g) => g.id === id) || null;
}

// The visitor's address, stated to the gateway whose limits count it. Without it every visitor shares this
// worker's one address and one anonymous client can fill the bucket for all. `cf-connecting-ip` is the
// address the platform's edge saw; the MAC over it and the minute, under GATEWAY_EDGE_SECRET (a variable of
// this worker and a setting of the gateway, the same value), is what lets the gateway believe it: the header
// alone, written by anyone, is ignored there. No secret (or a short one): nothing is stated, and a notice
// says so once.
const EDGE_IP_HEADER = "x-gateway-client-ip";
const EDGE_MAC_HEADER = "x-gateway-client-mac";
const EDGE_SECRET_MIN_LENGTH = 16;
let edgeNoticeShown = false;
async function edgeHeaders(
  env: Env,
  request: Request,
  gw: Gateway,
): Promise<Record<string, string>> {
  const secret = (env.GATEWAY_EDGE_SECRET ?? "").trim();
  if (secret.length < EDGE_SECRET_MIN_LENGTH) {
    if (!edgeNoticeShown) {
      edgeNoticeShown = true;
      console.warn(
        JSON.stringify({
          app: "edge_secret_unset",
          detail:
            "GATEWAY_EDGE_SECRET is not set (or shorter than 16 characters): the gateway's sign-in limits count this app's address, not the visitor's",
        }),
      );
    }
    return {};
  }
  // Only the home gateway shares the secret.
  if (gw.id) return {};
  const raw = (request.headers.get("cf-connecting-ip") || "").trim();
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(raw)) return {};
  const address = raw.toLowerCase();
  const minute = Math.floor(Date.now() / 60000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode("edge-v1\n" + address + "\n" + minute),
  );
  const hex = Array.from(new Uint8Array(mac), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return { [EDGE_IP_HEADER]: address, [EDGE_MAC_HEADER]: minute + "." + hex };
}

async function githubStart(
  request: Request,
  url: URL,
  gateways: Gateways,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  const gw = signInGateway(gateways, url.searchParams.get("gateway") || "");
  if (!gw) return loginFailure("failed", request);
  const origin = gw.origin;
  const next = safeNextPath(url.searchParams.get("next") || "/");
  // Adding another gateway is a thing a signed-in person does: home's session first.
  if (gw.id) {
    const token = await pageSession(request, url, gateways[0].origin);
    if (typeof token !== "string") return token;
  }
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const upstream = await fetch(new URL(UPSTREAM_START, origin).toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: url.origin,
      ...(await edgeHeaders(env, request, gw)),
    },
    body: JSON.stringify({
      provider: "github",
      callbackURL:
        FINISH_PATH + "?next=" + encodeURIComponent(next) + "&n=" + nonce,
      errorCallbackURL: LOGIN_PATH,
      disableRedirect: true,
    }),
    redirect: "manual",
  });
  if (upstream.status === 501) return loginFailure("web_flow_off", request, gw);
  let to = upstream.status === 200 ? text((await jsonOf(upstream)).url) : "";
  if (!/^https?:\/\//.test(to)) return loginFailure("failed", request, gw);
  // Refused as one account: GitHub is to ask which one, or it brings the same one straight back.
  if (url.searchParams.get("account") === "other") {
    const ask = new URL(to);
    ask.searchParams.set("prompt", "select_account");
    to = ask.toString();
  }
  const headers = new Headers({ location: to, "cache-control": "no-store" });
  for (const c of baSetCookies(upstream)) headers.append("set-cookie", c);
  headers.append(
    "set-cookie",
    NONCE_COOKIE +
      "=" +
      nonce +
      "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600",
  );
  // Which gateway this sign-in is for, for the callback and the finish (home's: nothing to remember).
  // (Home's is nothing: a stale one left by an earlier sign-in is cleared.)
  if (gw.id)
    headers.append(
      "set-cookie",
      GATEWAY_COOKIE +
        "=" +
        gw.id +
        "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600",
    );
  else if (cookieValue(request, GATEWAY_COOKIE))
    headers.append(
      "set-cookie",
      GATEWAY_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
    );
  return new Response(null, { status: 302, headers });
}

/**
 * A callback or finish whose sign-in is spent or unknown. A browser that is signed in already (the page was
 * reloaded, or opened twice) goes on to the app: there is nothing to start again. Anyone else is told to.
 */
async function spentSignIn(
  request: Request,
  url: URL,
  gw: Gateway,
  next: string,
): Promise<Response> {
  if (
    !gw.id &&
    (await hasSession(request, url, gw.origin, sessionToken(request)).catch(
      () => false,
    ))
  ) {
    const headers = new Headers({
      location: next,
      "cache-control": "no-store",
    });
    for (const c of clearBaCookies(request)) headers.append("set-cookie", c);
    return new Response(null, { status: 302, headers });
  }
  return loginFailure("state", request, gw);
}

async function githubCallback(
  request: Request,
  url: URL,
  gateways: Gateways,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  // The gateway this browser began the sign-in at: its cookie, checked against the list (a value that
  // names no gateway of ours is a sign-in that did not begin here).
  const gw = signInGateway(gateways, cookieValue(request, GATEWAY_COOKIE));
  if (!gw) return loginFailure("state", request);
  const origin = gw.origin;
  const refused = url.searchParams.get("error");
  if (refused) return loginFailure(loginReason(refused), request, gw);
  const target = new URL(UPSTREAM_CALLBACK, origin);
  target.search = url.search;
  const headers = new Headers({
    accept: "application/json",
    ...(await edgeHeaders(env, request, gw)),
  });
  const cookie = baCookies(request);
  if (cookie) headers.set("cookie", cookie);
  const upstream = await fetch(target.toString(), {
    method: "GET",
    headers,
    redirect: "manual",
  });
  const where = upstream.headers.get("location") || "";
  if (upstream.status !== 302 && upstream.status !== 301)
    return loginFailure(
      upstream.status === 501 ? "web_flow_off" : "failed",
      request,
      gw,
    );
  // Better Auth answers a failure as `<errorURL>?error=<code>` (our login route, or its own
  // error page): worded here, never relayed. Anything else must be the hop to this worker's own
  // finish route -- nothing Better Auth says is followed to another place.
  let finish: URL;
  try {
    finish = new URL(where, url.origin);
  } catch {
    return loginFailure("failed", request, gw);
  }
  const code = finish.searchParams.get("error");
  if (code) {
    const reason = loginReason(code);
    return reason === "state"
      ? spentSignIn(request, url, gw, "/")
      : loginFailure(reason, request, gw);
  }
  if (finish.origin !== url.origin || finish.pathname !== FINISH_PATH)
    return loginFailure("failed", request, gw);
  const out = new Headers({
    location: finish.pathname + finish.search,
    "cache-control": "no-store",
  });
  for (const c of baSetCookies(upstream)) out.append("set-cookie", c);
  return new Response(null, { status: 302, headers: out });
}

async function githubFinish(
  request: Request,
  url: URL,
  gateways: Gateways,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  const gw = signInGateway(gateways, cookieValue(request, GATEWAY_COOKIE));
  if (!gw) return loginFailure("state", request);
  const origin = gw.origin;
  const next = safeNextPath(url.searchParams.get("next") || "/");
  const cookie = baCookies(request);
  if (!cookie) return spentSignIn(request, url, gw, next);
  // The sign-in this browser started, and no other: the nonce in its cookie is the one the finish URL carries.
  const mine = cookieValue(request, NONCE_COOKIE);
  const given = url.searchParams.get("n") || "";
  if (!NONCE_SHAPE.test(mine) || mine !== given)
    return spentSignIn(request, url, gw, next);
  const upstream = await fetch(new URL(UPSTREAM_SESSION, origin).toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie,
    },
    body: "{}",
    redirect: "manual",
  });
  if (upstream.status !== 201) {
    const code = refusalOf(await jsonOf(upstream)).code || "failed";
    const reason = code === "no_session" ? "state" : code;
    return reason === "state"
      ? spentSignIn(request, url, gw, next)
      : loginFailure(reason, request, gw);
  }
  const minted = await jsonOf(upstream);
  const token = text(minted.token);
  if (!TOKEN_SHAPE.test(token)) return loginFailure("bad_mint", request, gw);
  const leftS = Number(minted.expires_at)
    ? Math.floor((Number(minted.expires_at) - Date.now()) / 1000)
    : 0;
  const maxAge = leftS > 0 ? leftS : DEFAULT_SESSION_MAX_AGE_S;
  const headers = new Headers({ location: next, "cache-control": "no-store" });
  // The minted token goes in THIS gateway's cookie and no other's.
  headers.append("set-cookie", sessionCookie(token, maxAge, gw.cookie));
  for (const c of clearBaCookies(request)) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

/**
 * `GET /auth/gateways`: the gateways this app serves, for a person with a live home session (the list
 * names teams, so it is not a public page): `{gateways: [{id, label, home, signedIn}]}`, home first.
 * `signedIn` is whether this browser holds a session cookie for it; whether the gateway still honours
 * it is asked of that gateway (`/g/<id>/auth/whoami`).
 */
async function gatewaysRoute(
  request: Request,
  url: URL,
  gateways: Gateways,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "GET only.");
  const token = sessionToken(request);
  let ok: boolean;
  try {
    ok = await hasSession(request, url, gateways[0].origin, token);
  } catch (e) {
    return unavailable(e);
  }
  if (!ok)
    return jsonError(
      401,
      "unauthorized",
      "No session. Sign in at " + LOGIN_PATH + ".",
      token ? { "set-cookie": CLEAR_SESSION } : undefined,
    );
  const list = gateways.map((g) => ({
    id: g.id,
    label: g.label,
    home: g.id === "",
    signedIn: !!sessionToken(request, g.cookie),
  }));
  return new Response(JSON.stringify({ gateways: list }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

async function authRoute(
  request: Request,
  url: URL,
  gateways: Gateways,
  env: Env,
  gw: Gateway = gateways[0],
): Promise<Response> {
  const origin = gw.origin;
  const bare = url.pathname.replace(/\/+$/, "");
  // Another gateway's auth routes are the three a page asks of it, nothing that signs in or opens a pod.
  const key = request.method + " " + bare;
  if (gw !== gateways[0] && !AUTH_ROUTES[key])
    return jsonError(
      404,
      "not_found",
      "Not an app route: " + request.method + " " + url.pathname,
    );
  if (gw === gateways[0]) {
    if (bare === START_PATH) return githubStart(request, url, gateways, env);
    if (bare === CALLBACK_PATH)
      return githubCallback(request, url, gateways, env);
    if (bare === FINISH_PATH) return githubFinish(request, url, gateways);
    if (bare === GATEWAYS_PATH) return gatewaysRoute(request, url, gateways);
    if (bare === POD_SIGNIN_PATH) return podSignIn(request, url, origin, env);
    if (bare === BOARD_SIGNIN_PATH) return boardSignIn(request, url, origin);
    if (bare === TOOLS_SIGNIN_PATH) return toolsSignIn(request, url, origin);
  }
  const route = AUTH_ROUTES[key];
  if (!route)
    return jsonError(
      404,
      "not_found",
      "Not an app route: " + request.method + " " + url.pathname,
    );
  const refused = refuseForeignWrite(request, url);
  if (refused) return refused;
  const token = route.bearer ? sessionToken(request, gw.cookie) : "";
  if (route.clears) {
    if (token) {
      sessionCache.delete(token);
      // First, while the token still opens: the sign-ins this person made through other pages'
      // frontends (a board's own page, job 8) end with the app's. This worker's own call, never a path
      // the page can reach; a server without it, or one that is down, does not keep anyone signed in here.
      try {
        await gatewayCall(origin, FRONTEND_SESSIONS_PATH, token, "DELETE");
      } catch {
        // as below: the cookie is cleared either way
      }
      try {
        await forward(request, url, origin, token, "{}");
      } catch {
        // The cookie is cleared either way: signing out of THIS browser
        // never waits on the server.
      }
    }
    // Only this gateway's cookie ends: signing out of one gateway leaves the others.
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "set-cookie": clearSession(gw.cookie),
      },
    });
  }
  const upstream = await forward(request, url, origin, token);
  if (route.bearer === true && upstream.status === 401)
    return relay(upstream, { "set-cookie": clearSession(gw.cookie) });
  return relay(upstream);
}

// The workspace's live socket, `GET /w/:ws/ws` with `Upgrade: websocket`,
// forwarded with the session's token as the bearer. The browser sends the
// session cookie on ANY page's handshake, so a handshake whose Origin is not
// this app (or that names none) is refused: no other site may open a socket
// that acts as the signed-in person. The upstream answer (the 101 and its
// socket) is returned as is -- re-wrapping it would drop the socket.
const WS_PATH = /^\/w\/[^/]+\/ws$/;
async function workspaceSocket(
  request: Request,
  url: URL,
  origin: string,
  token: string,
): Promise<Response> {
  if (request.method !== "GET")
    return jsonError(405, "method_not_allowed", "A socket is opened with GET.");
  if (!WS_PATH.test(url.pathname))
    return jsonError(404, "not_found", "Only /w/:workspace/ws is a socket.");
  if (request.headers.get("origin") !== url.origin)
    return jsonError(403, "foreign_origin", "Sockets open from this app only.");
  const headers = upstreamHeaders(request, url, token);
  headers.set("upgrade", "websocket");
  for (const name of [
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
  ]) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  return fetch(new URL(url.pathname + url.search, origin).toString(), {
    method: "GET",
    headers,
    redirect: "manual",
  });
}

async function workspaceRoute(
  request: Request,
  url: URL,
  gw: Gateway,
): Promise<Response> {
  const token = sessionToken(request, gw.cookie);
  if (!token)
    return jsonError(
      401,
      "unauthorized",
      "No session. Sign in at " + LOGIN_PATH + ".",
    );
  if ((request.headers.get("upgrade") || "").toLowerCase() === "websocket")
    return workspaceSocket(request, url, gw.origin, token);
  const refused = refuseForeignWrite(request, url);
  if (refused) return refused;
  const upstream = await forward(request, url, gw.origin, token);
  if (upstream.status === 401) {
    sessionCache.delete(token);
    return relay(upstream, { "set-cookie": clearSession(gw.cookie) });
  }
  return relay(upstream);
}

// The boards (job 2): `/b` and `/b/<board>/...`, forwarded with the session's
// bearer like /w/*. What differs is in the header comment: the feed is a
// stream, an attachment is raw bytes, and no profile header crosses.
const BOARD_UPLOAD = /^\/b\/[a-z0-9][a-z0-9-]{0,62}\/attachments\/?$/;
const BOARD_HEADERS = ["last-event-id", "x-board-filename"];

function refuseForeignBoardWrite(request: Request, url: URL): Response | null {
  if (request.method === "POST" && BOARD_UPLOAD.test(url.pathname)) {
    // Raw bytes of any type: so the proof that this app sent it must be explicit. A browser
    // sets Origin on every cross-origin POST and on every same-origin one made by script;
    // the filename header is not one a form or a simple request can carry.
    if (request.headers.get("origin") !== url.origin)
      return jsonError(
        403,
        "foreign_origin",
        "Writes come from this app only.",
      );
    if (!request.headers.get("x-board-filename"))
      return jsonError(400, "no_filename", "An upload names its file.");
    return null;
  }
  return refuseForeignWrite(request, url);
}

async function boardRoute(
  request: Request,
  url: URL,
  gw: Gateway,
): Promise<Response> {
  const origin = gw.origin;
  // A frontend's ticket is minted by this worker's own page, after the person agreed (job 8),
  // and spent by the frontend's server at gateway: neither is the page's to call.
  // Judged on the path as a decoded, canonical one: `%74icket`, `frontends%2Fticket` and `ticket//` are the same route.
  let decoded: string;
  try {
    decoded = canonicalPath(decodeURIComponent(url.pathname));
  } catch {
    decoded = "";
  }
  if (
    !decoded ||
    /^\/b\/[^/]+\/x\/frontends\/(?:ticket|session)$/i.test(decoded)
  )
    return jsonError(
      404,
      "not_found",
      "Not an app route: " + request.method + " " + url.pathname,
    );
  const token = sessionToken(request, gw.cookie);
  if (!token)
    return jsonError(
      401,
      "unauthorized",
      "No session. Sign in at " + LOGIN_PATH + ".",
    );
  const refused = refuseForeignBoardWrite(request, url);
  if (refused) return refused;
  const target = new URL(url.pathname + url.search, origin);
  const headers = upstreamHeaders(request, url, token);
  for (const name of BOARD_HEADERS) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  const upstream = await fetch(target.toString(), {
    method: request.method,
    headers,
    redirect: "manual",
    ...pipedBody(request),
  });
  // The board answers 401 to a token the gateway no longer knows: the session is over.
  if (upstream.status === 401) {
    sessionCache.delete(token);
    return relay(upstream, { "set-cookie": clearSession(gw.cookie) });
  }
  if (
    upstream.ok &&
    asksForPage(request, url) &&
    /^text\/html\b/i.test(upstream.headers.get("content-type") ?? "")
  ) {
    const page = relay(upstream, PAGE_HEADERS);
    page.headers.delete("content-disposition");
    return page;
  }
  return relay(upstream);
}

/** What an attached page may do in the app's frame: run what is written in it, and nothing else. */
const PAGE_HEADERS: Record<string, string> = {
  "content-security-policy": [
    "sandbox allow-scripts",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "webrtc 'block'",
  ].join("; "),
  "x-frame-options": "SAMEORIGIN",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "referrer-policy": "no-referrer",
};

/** The app's own frame asks for an attachment as a page. Anything else gets it as the file it is. */
const asksForPage = (request: Request, url: URL): boolean =>
  request.method === "GET" &&
  /^\/b\/[^/]+\/attachments\/[^/]+$/.test(url.pathname) &&
  url.searchParams.get("view") === "page" &&
  request.headers.get("sec-fetch-dest") === "iframe";

// Job 7: the person's connected services. The four API calls are forwarded
// like /w/*; the link the app renders (`GET /connect/:name/start`) is this
// worker's own navigation; the callback is gateway's origin and never this one.
async function connectRoute(
  request: Request,
  url: URL,
  origin: string,
): Promise<Response> {
  const m = /^\/connect(?:\/([^/]+)(?:\/(start|callback))?)?$/.exec(
    url.pathname.replace(/\/+$/, ""),
  );
  const name = m && m[1] ? decodeURIComponent(m[1]) : "";
  if (
    !m ||
    (m[1] && !CONNECT_NAME.test(name)) ||
    (m[2] === "callback" && request.method !== "GET")
  )
    return jsonError(
      404,
      "not_found",
      "Not an app route: " + request.method + " " + url.pathname,
    );
  const verb = m[2] || "";
  if (verb === "start" && request.method === "GET")
    return connectStart(request, url, origin, name);
  if (verb === "callback") return connectCallback(request, url, origin, name);
  const forwarded =
    (!name && (request.method === "GET" || request.method === "POST")) ||
    (name && !verb && request.method === "DELETE") ||
    (verb === "start" && request.method === "POST");
  if (!forwarded)
    return jsonError(
      404,
      "not_found",
      "Not an app route: " + request.method + " " + url.pathname,
    );
  const token = sessionToken(request);
  if (!token)
    return jsonError(
      401,
      "unauthorized",
      "No session. Sign in at " + LOGIN_PATH + ".",
    );
  const refused = refuseForeignWrite(request, url);
  if (refused) return refused;
  // A write carries nothing of the page's: what the connection covers is
  // chosen at the service, so the body gateway sees is always empty.
  const upstream = await forward(
    request,
    url,
    origin,
    token,
    request.method === "POST" ? "{}" : undefined,
  );
  if (upstream.status === 401) {
    sessionCache.delete(token);
    return relay(upstream, { "set-cookie": CLEAR_SESSION });
  }
  return relay(upstream);
}

/** 302 to the Settings screen with a short reason code it words (never gateway's or the service's text). */
function connectFailure(reason: string): Response {
  const headers = new Headers({
    location: CONNECTORS_PATH + "?connect_error=" + encodeURIComponent(reason),
    "cache-control": "no-store",
  });
  return new Response(null, { status: 302, headers });
}

// The service sends the browser to gateway's callback, which hands it on to
// THIS origin (a browser at gateway's origin proves nothing about who started
// the connection: the consent link can be sent to someone else). Here the
// browser has the person's session: gated like a page, then gateway's POST
// with the bearer finishes the connection only for the person who started
// it, and the browser goes to the Settings screen it names. Only the path
// /you/connectors of the answer is followed, with its query, on THIS origin.
async function connectCallback(
  request: Request,
  url: URL,
  origin: string,
  name: string,
): Promise<Response> {
  const token = await pageSession(request, url, origin);
  if (typeof token !== "string") return token;
  const body: Record<string, string> = {};
  // `iss` is the issuer's own name for itself (RFC 9207): gateway holds it against the issuer the
  // connection was started with, and refuses a connection to an issuer that sends one when it is missing.
  for (const key of ["code", "state", "error", "iss"]) {
    const v = url.searchParams.get(key);
    if (v !== null && v.length <= 2048) body[key] = v;
  }
  const upstream = await gatewayCall(
    origin,
    CONNECT_PREFIX + "/" + encodeURIComponent(name) + "/callback",
    token,
    "POST",
    body,
  );
  if (upstream.status === 401) return sessionOver(token, url);
  const answer = await jsonOf(upstream);
  if (upstream.status !== 200)
    return connectFailure(refusalOf(answer).code || "failed");
  let to: URL;
  try {
    to = new URL(text(answer.location));
  } catch {
    return connectFailure("failed");
  }
  if (to.pathname !== CONNECTORS_PATH) return connectFailure("failed");
  return new Response(null, {
    status: 302,
    headers: {
      location: CONNECTORS_PATH + to.search,
      "cache-control": "no-store",
    },
  });
}

// A plain link in the app: gated like a page, then gateway's POST with the
// bearer, then the browser goes to the service's consent page.
async function connectStart(
  request: Request,
  url: URL,
  origin: string,
  name: string,
): Promise<Response> {
  const token = await pageSession(request, url, origin);
  if (typeof token !== "string") return token;
  // The body is empty: what the connection covers is chosen at the service.
  const upstream = await gatewayCall(
    origin,
    CONNECT_PREFIX + "/" + encodeURIComponent(name) + "/start",
    token,
    "POST",
    {},
  );
  if (upstream.status === 401) return sessionOver(token, url);
  const answer = await jsonOf(upstream);
  if (upstream.status !== 200)
    return connectFailure(refusalOf(answer).code || "failed");
  let to: URL;
  try {
    to = new URL(text(answer.url));
  } catch {
    return connectFailure("failed");
  }
  if (to.protocol !== "https:") return connectFailure("failed");
  return new Response(null, {
    status: 302,
    headers: { location: to.toString(), "cache-control": "no-store" },
  });
}

// Serve the built index.html WITHOUT changing the browser's URL. Request
// SHELL_PATH, NOT "/index.html": Pages canonicalises .html to its pretty URL,
// so the .html form answers a 308 -- and returning a redirect to the browser
// destroys the deep link. If the shell ever redirects, follow it once here.
//
// SHELL_PATH carries a query of its own because env.ASSETS answers through
// Cloudflare's edge cache, keyed by URL and NOT purged by a new deployment:
// the Expo build's `/` and `/login` sat there for a day (`cf-cache-status:
// HIT`, `age: 82410`) after the Vite build replaced them, handing every
// visitor a page whose bundles were gone. A key no earlier build used, with
// `_headers` keeping HTML out of that cache, is what makes a deploy show.
const SHELL_PATH = "/?app-shell=1";
async function serveAppShell(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const shell = new URL(SHELL_PATH, url.origin);
  let res = await env.ASSETS.fetch(
    new Request(shell, { method: "GET", headers: request.headers }),
  );
  if (res.status >= 300 && res.status < 400) {
    const target = new URL(res.headers.get("location") || "/", url.origin);
    res = await env.ASSETS.fetch(
      new Request(target, { method: "GET", headers: request.headers }),
    );
  }
  return protectedPage(
    new Response(res.body, { status: 200, headers: res.headers }),
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // ONE spelling of the path before any rule looks at it: runs of slashes collapsed, none at the end.
    // Gateway ignores a trailing slash, so a rule written for `.../ticket` must also see `.../ticket//`.
    url.pathname = canonicalPath(url.pathname);
    const pathname = url.pathname;
    const api = isApiPath(pathname);

    // Everything that talks to gateway needs its origin, and a
    // misconfigured one is a loud 500 rather than a redirect loop.
    const servedGateways = (): Gateways | Response => {
      try {
        return gatewayList(env, url.hostname);
      } catch (e) {
        return jsonError(
          500,
          "misconfigured",
          e instanceof Error ? e.message : String(e),
        );
      }
    };

    // Another gateway's API: `/g/<id>/b/...`, `/g/<id>/w/...`, `/g/<id>/auth/...`, forwarded to ITS origin
    // with ITS cookie's token (job 9). The page routes under `/g/<id>/...` are the app's own and fall through.
    const extra = /^\/g\/([^/]+)(\/.*)?$/.exec(pathname);
    if (extra) {
      const id = extra[1] ?? "";
      const rest = extra[2] ?? "";
      if (isApiPath(rest)) {
        const gateways = servedGateways();
        if (gateways instanceof Response) return gateways;
        const gw = GATEWAY_ID.test(id)
          ? gateways.find((g) => g.id === id)
          : null;
        if (!gw)
          return jsonError(
            404,
            "unknown_gateway",
            "This app serves no gateway called " + id + ".",
          );
        url.pathname = rest;
        try {
          if (isAuthPath(rest))
            return await authRoute(request, url, gateways, env, gw);
          if (isBoardPath(rest)) return await boardRoute(request, url, gw);
          if (isWorkspacePath(rest))
            return await workspaceRoute(request, url, gw);
        } catch (e) {
          return unavailable(e);
        }
        return jsonError(
          404,
          "not_found",
          "Not an app route: " + request.method + " " + pathname,
        );
      }
    }

    if (api) {
      const gateways = servedGateways();
      if (gateways instanceof Response) return gateways;
      const home = gateways[0];
      try {
        if (isAuthPath(pathname))
          return await authRoute(request, url, gateways, env);
        if (isConnectPath(pathname))
          return await connectRoute(request, url, home.origin);
        if (isBoardPath(pathname)) return await boardRoute(request, url, home);
        return await workspaceRoute(request, url, home);
      } catch (e) {
        return unavailable(e);
      }
    }

    // Never serve an HTML document by its file name: canonicalise it to the
    // clean route first, where the session gate below runs. Otherwise
    // `/index.html` would be a cacheable back door around `/`.
    if (pathname.endsWith(".html")) {
      // One leading slash, whatever came in: `//evil.example/x.html` would otherwise answer
      // `Location: //evil.example/x`, a redirect to another site before any sign-in.
      const cleanPath =
        "/" +
        (pathname === "/index.html" ? "" : pathname.slice(0, -5)).replace(
          /^[/\\]+/,
          "",
        );
      return new Response(null, {
        status: 308,
        headers: {
          location: cleanPath + url.search,
          "cache-control": "no-store",
        },
      });
    }

    // Anything with a file extension is a sub-resource and belongs to ASSETS
    // (with the miss-to-404 guard). This app's routes (apps/client/src/main.tsx)
    // carry no dot, so the rule cannot shadow a page. NOT gated: the shell is
    // public (job 1 above).
    if (/\.[a-z0-9]+$/i.test(pathname)) {
      return assetOrNotFound(request, pathname, env);
    }

    // A route. The login route is the one route anyone may load.
    if (!isLoginRoute(pathname)) {
      const gateways = servedGateways();
      if (gateways instanceof Response) return gateways;
      const token = await pageSession(request, url, gateways[0].origin);
      if (typeof token !== "string") return token;
    }

    // Every route is the one shell at the requested URL (the router runs in
    // the browser). Never ASSETS for the route's own path: a single page app
    // has no file there, and the edge cache may still hold an older build's.
    return serveAppShell(request, url, env);
  },
};
