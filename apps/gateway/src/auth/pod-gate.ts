// THE POD GATE (the Cloudflare-Access pattern, without Cloudflare Access).
//
// Every pod hostname on the host (`dev-{user}.<zone>`, `{port}-dev-{user}.<zone>`) is routed by Traefik behind a
// forwardAuth middleware that asks this server `GET /auth/verify` before every request. What admits a request is a
// `__Host-cn_pod` cookie: a signed token bound to ONE host (`{host, login, id, exp}`, HMAC under a key derived from
// GATEWAY_BROKER_SECRET, 12 hours), set by this server on that host alone, so the app's own session token never reaches
// a pod host, and a pod's page can read nothing that opens another pod.
//
// The hop between the two is a TICKET: the signed-in app asks `POST /auth/pod-ticket {host, bind}` (bearer: the person's
// token) and sends the browser to `https://<host>/.cn/auth/callback?ticket=...`, a path Traefik routes to this server
// WITHOUT the middleware; the server takes the ticket and sets the cookie. `bind` is the digest of a nonce the browser
// holds: /auth/verify sets that nonce as a `__Host-cn_pod_nonce` cookie on the pod host before the round trip and passes
// its digest on, and the callback takes the ticket only with the cookie's own digest, so a ticket opens a session only in
// the browser that began it. A person who loses push access loses every pod within GATEWAY_ACCESS_RECHECK_S, because
// /auth/verify asks the same gates again.
import { hasControls } from "../shared/text.ts";
import type { Env, Settings } from "../shared/env.ts";
import {
  base64url,
  hex,
  hmacHex,
  randomBytes,
  sameHex,
  sha256,
  unbase64Text,
  utf8,
} from "../shared/encoding.ts";
import { text } from "../shared/http.ts";
import { at, parseJson, string } from "../shared/json.ts";
import { verifyWithAny } from "../shared/keys.ts";
import { LOGIN_RE } from "../shared/names.ts";
import { accessStillOk } from "./access.ts";
import { authStore } from "./client.ts";
import type { Person } from "./errors.ts";
import {
  gated,
  type GithubSettings,
  type PodSettings,
  podSettings,
} from "./settings.ts";
import { TICKET_SHAPE } from "./tickets.ts";

/**
 * The cookies' names: `__Host-` prefixed, so a browser accepts them only as written by that exact host over HTTPS with
 * Path=/ and no Domain. A page on a sibling hostname (another pod) cannot plant one by setting a cookie for the parent.
 */
const COOKIE = "__Host-cn_pod";
const COOKIE_MAX_AGE_S = 12 * 60 * 60;
const NONCE_COOKIE = "__Host-cn_pod_nonce";
const NONCE_MAX_AGE_S = 10 * 60;
const NONCE_SHAPE = /^[a-f0-9]{32}$/;
export const POD_BIND_SHAPE = /^[a-f0-9]{64}$/;
/** The pod-host path Traefik sends to this server without asking first; `/.cn/auth/<x>` is `/auth/pod/<x>` here. */
export const POD_PATH_PREFIX = "/.cn/auth";

const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/**
 * The first label of a name under the zone that is never a pod's: the project's own service names. A pod's hostnames come
 * from templates this server does not read (`hostnames` in the fleet), so this is not a list of what a pod may be called,
 * only of what it is certainly not.
 */
const NOT_A_POD_LABEL = new Set([
  "api",
  "app",
  "www",
  "gateway",
  "auth",
  "mail",
  "admin",
]);

/**
 * A pod host under the zone (a port stripped, lower case), or null. It is strictly BELOW the zone and never the gateway's
 * own host, the app's own host or a service name of the project, because the gate sets a cookie that signs a person in to
 * whatever name it is given.
 */
export function podHost(pod: PodSettings, raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/:\d+$/, "");
  if (!pod.zone || !HOST_RE.test(host) || !host.endsWith(`.${pod.zone}`))
    return null;
  if (host === pod.gatewayHost || host === pod.appHost) return null;
  const label =
    host
      .slice(0, -(pod.zone.length + 1))
      .split(".")
      .at(-1) ?? "";
  return NOT_A_POD_LABEL.has(label) ? null : host;
}

function cookieValue(request: Request, name: string): string {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=").trim();
  }
  return "";
}
const setCookie = (name: string, value: string, maxAgeS: number): string =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;

// The cookie's key: derived from the broker secret with its own domain, so a cookie can never pass as a broker capability
// or the reverse.
const podMac = async (secret: string, payload: string): Promise<string> =>
  hmacHex(
    await hmacHex(secret, "factory-pod-auth"),
    `pod-cookie-v1\n${payload}`,
  );

interface PodSession extends Person {
  readonly exp: number;
}

/** `v1.<base64url {host, login, id, exp}>.<hmac hex>`: the cookie's value, signed under the current secret alone. */
export async function mintPodCookie(
  env: Settings,
  host: string,
  { login, github_id, exp }: PodSession,
): Promise<string> {
  const payload = base64url(
    utf8(JSON.stringify({ host, login, id: github_id, exp })),
  );
  return `v1.${payload}.${await podMac(env.GATEWAY_BROKER_SECRET ?? "", payload)}`;
}

/**
 * The person a cookie admits on `host` right now, or null (bad signature, another host, expired). The signature may be
 * under the secret or, during a rotation, the previous one (src/shared/keys.ts).
 */
export async function readPodCookie(
  env: Settings,
  value: string,
  host: string,
  now = Date.now(),
): Promise<PodSession | null> {
  const [, payload, mac] =
    /^v1\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(value) ?? [];
  if (!payload || !mac) return null;
  if (
    (await verifyWithAny(
      env,
      async (secret) => sameHex(mac, await podMac(secret, payload)),
      "pod-cookie",
    )) === null
  )
    return null;
  const claims = parseJson(unbase64Text(payload));
  const [login, github_id, exp] = [
    string(at(claims, "login")),
    at(claims, "id"),
    at(claims, "exp"),
  ];
  if (
    at(claims, "host") !== host ||
    !LOGIN_RE.test(login) ||
    !Number.isInteger(github_id) ||
    typeof exp !== "number" ||
    exp <= now
  )
    return null;
  return { login, github_id: Number(github_id), exp };
}

/** What a pod's ticket is good for: the host, and the browser that holds the nonce whose digest `bind` is. */
const purposeOf = (host: string, bind: string): string => `${host}|${bind}`;
const bindOf = (nonce: string): Promise<string> =>
  sha256(`pod-nonce-v1\n${nonce}`);

export const issuePodTicket = (
  env: Env,
  person: Person,
  host: string,
  bind: string,
) => authStore(env).tickets.issue(purposeOf(host, bind), person);

/** A same-host path to land on after the callback, or `/`: never another origin. */
function safePath(next: string | null): string {
  if (
    !next?.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    hasControls(next)
  )
    return "/";
  return next === POD_PATH_PREFIX || next.startsWith(`${POD_PATH_PREFIX}/`)
    ? "/"
    : next;
}

// The gate answers a BROWSER, or Traefik on its behalf: plain text.
const plain = (
  status: number,
  body: string,
  headers?: Record<string, string>,
): Response => text(`${body}\n`, status, headers);
const forwardedHost = (request: Request, url: URL): string =>
  request.headers.get("x-forwarded-host") || url.host;

/**
 * The forwardAuth target. Traefik sends the original request's headers and X-Forwarded-{Host,Uri,Proto}; the answer is
 * 200 (plus X-Forwarded-User, which Traefik copies onto the request) or a 302 to the app's sign-in.
 */
export async function podVerify(
  env: Env,
  github: GithubSettings,
  request: Request,
  url: URL,
): Promise<Response> {
  // Open mode has no principals: nothing gates the workspace, nothing gates a pod.
  if (github.mode !== "github") return plain(200, "ok");
  if (github.gateProblem)
    return plain(503, `the admission gate is unusable: ${github.gateProblem}`);
  const pod = podSettings(env);
  if (!pod.configured)
    return plain(
      503,
      "the pod gate is not configured: this server knows no pod zone (GATEWAY_POD_ZONE) or app origin (GATEWAY_APP_ORIGIN)",
    );
  if (!env.GATEWAY_BROKER_SECRET)
    return plain(
      501,
      "this gateway holds no broker secret, so it cannot sign pod cookies",
    );
  const raw = forwardedHost(request, url);
  const host = podHost(pod, raw);
  if (!host)
    return plain(
      403,
      `${raw} is not a pod host under ${pod.zone}; the pod gate protects pod hostnames only`,
    );
  const who = await readPodCookie(env, cookieValue(request, COOKIE), host);
  if (who && (await mayOpen(env, github, who)))
    return plain(200, who.login, { "x-forwarded-user": who.login });
  const uri = request.headers.get("x-forwarded-uri") || "/";
  const proto =
    request.headers.get("x-forwarded-proto") === "http" ? "http" : "https";
  return toSignIn(
    request,
    pod,
    host,
    `${proto}://${host}${uri.startsWith("/") ? uri : "/"}`,
  );
}

async function mayOpen(
  env: Env,
  github: GithubSettings,
  who: Person,
): Promise<boolean> {
  if (!gated(github)) return true;
  const person = await authStore(env).people.byId(who.github_id);
  return person !== null && (await accessStillOk(env, github, person)).ok;
}

// The sign-in this browser begins here: a nonce cookie on THIS host, and its digest in the address the app is sent, so the
// ticket the app asks for can only be spent by the browser that holds the cookie (`podCallback`). A cookie already there is
// kept, so the requests a page makes at once (a favicon, a script) do not each replace the one the person's sign-in is
// about to be bound to.
async function toSignIn(
  request: Request,
  pod: PodSettings,
  host: string,
  next: string,
): Promise<Response> {
  const held = cookieValue(request, NONCE_COOKIE);
  const nonce = NONCE_SHAPE.test(held) ? held : hex(randomBytes(16));
  return plain(302, `sign in at ${pod.appOrigin} to open ${host}`, {
    location: `${pod.appOrigin}/auth/pod?next=${encodeURIComponent(next)}&bind=${await bindOf(nonce)}`,
    "set-cookie": setCookie(NONCE_COOKIE, nonce, NONCE_MAX_AGE_S),
  });
}

/** Reached ON THE POD HOST as `/.cn/auth/callback?ticket&next`: the ticket becomes the host's cookie. */
export async function podCallback(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response> {
  const pod = podSettings(env);
  if (!pod.configured)
    return plain(503, "the pod gate is not configured on this server");
  if (!env.GATEWAY_BROKER_SECRET)
    return plain(
      501,
      "this gateway holds no broker secret, so it cannot sign pod cookies",
    );
  const raw = forwardedHost(request, url);
  const host = podHost(pod, raw);
  if (!host) return plain(403, `${raw} is not a pod host under ${pod.zone}`);
  const ticket = url.searchParams.get("ticket") ?? "";
  if (!TICKET_SHAPE.test(ticket)) return plain(400, "ticket is required");
  // Only the browser that began this sign-in on this host holds the nonce the ticket was bound to. Without it the link is
  // someone else's (a ticket an attacker made for their own account, sent to a victim), and the ticket is left alone: it
  // is not spent by a browser that cannot use it.
  const nonce = cookieValue(request, NONCE_COOKIE);
  if (!NONCE_SHAPE.test(nonce))
    return plain(
      403,
      `this sign-in did not begin in this browser; open ${host} again`,
    );
  const who = await authStore(env).tickets.take(
    ticket,
    purposeOf(host, await bindOf(nonce)),
  );
  if (!who)
    return plain(
      403,
      `this sign-in link is used up, expired, or not for ${host}; open the page again`,
    );
  const cookie = await mintPodCookie(env, host, {
    ...who,
    exp: Date.now() + COOKIE_MAX_AGE_S * 1000,
  });
  const response = plain(302, `signed in to ${host} as ${who.login}`, {
    location: safePath(url.searchParams.get("next")),
  });
  response.headers.append(
    "set-cookie",
    setCookie(COOKIE, cookie, COOKIE_MAX_AGE_S),
  );
  // The nonce is spent with the ticket.
  response.headers.append("set-cookie", setCookie(NONCE_COOKIE, "", 0));
  return response;
}

export function podLogout(env: Env, request: Request, url: URL): Response {
  const host =
    podHost(podSettings(env), forwardedHost(request, url)) ?? url.host;
  return plain(200, `signed out of ${host}`, {
    "set-cookie": setCookie(COOKIE, "", 0),
  });
}
