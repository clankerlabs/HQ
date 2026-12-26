// Identity for gateway: every user and agent is a GitHub login.
//
// A person signs in once with GitHub (the CLI runs GitHub's device flow, or
// takes a GitHub token on stdin). The server asks GitHub who the token belongs
// to, checks the org and user gates, and mints its own gateway token bound to
// that login. The GitHub token is used for that one check and never stored.
//
// Agent ids are derived from the login, so nobody can name themselves:
//   octocat            the person
//   octocat.claude-1   an agent run by that person (GitHub logins have no dots,
//                      so the login is always the part before the first dot)
//
// The web (redirect) sign-in is Better Auth, run inside that same object (src/web-auth.js):
// GitHub's redirect and callback are its, and `POST /auth/session` turns its short session
// into one of these tokens at once, so the token below is the only credential anything
// else ever sees.
//
// Tokens live in one `Auth` Durable Object, hashed (SHA-256). A token carries
// its login, GitHub id, agent id and expiry; revoking one takes effect on the
// next request, because every request checks the store. The same object holds
// the pod gate's tickets and the connected services' rows (src/connect.js:
// sealed values this object cannot read).
//
// Who may sign in: any of an org gate (GATEWAY_GITHUB_ORG: one organisation or a comma
// separated list, a member of any one is admitted), a user list
// (GATEWAY_GITHUB_USERS), and a repository gate (GATEWAY_GITHUB_REPOS:
// push access to any one of them, asked of GitHub with the GitHub App, see
// src/github-app.js). The repository gate is re-asked every
// GATEWAY_ACCESS_RECHECK_S seconds (default 600), so a person who loses push
// access loses gateway within that window, not at token expiry. When GitHub
// cannot be asked, the last answer stands.
//
// A board can also be tied to a GitHub team (GATEWAY_BOARD_TEAMS, `board=org/team-slug`): only
// people in the team use the board, whatever the board's own grants say (src/board-teams.js is the
// one decision; `teamStillOk` below asks GitHub for it, with the same admission machine and the same
// recheck period and ceiling, one row per person and team in `team_access`).
//
// A board can also admit GUESTS (GATEWAY_BOARD_GUESTS, `board=login,...`): named logins that none of the
// gates above admit, for that board only (src/board-guests.js has the rule, src/guest-gate.js the front
// gate). A person who passes the gates is never a guest; one the gates definitely refuse and the setting
// names gets a token marked as a guest's, which `authenticate` lets reach nothing but those boards and its
// own sign-out. The list is read from the setting on every request, so removing a login ends its access
// with the next request the gateway answers under the new setting.
//
// THE POD GATE (the Cloudflare-Access pattern, without Cloudflare Access).
// Every pod hostname on the host (`dev-{user}.<zone>`, `{port}-dev-{user}.<zone>`)
// is routed by Traefik behind a forwardAuth middleware that asks this server
// `GET /auth/verify` before every request. What admits a request is a
// `__Host-cn_pod` cookie: a signed token bound to ONE host (`{host, login, id, exp}`,
// HMAC under a key derived from GATEWAY_BROKER_SECRET, 12 hours), set by this
// server on that host alone -- so the app's own session token never reaches
// a pod host, and a pod's page can read nothing that opens another pod. The
// hop between the two is a TICKET: the signed-in app asks
// `POST /auth/pod-ticket {host, bind}` (bearer: the person's token) for a
// single-use, 60-second nonce bound to host + login + `bind`, and sends the browser to
// `https://<host>/.cn/auth/callback?ticket=...`, a path Traefik routes to this
// server WITHOUT the middleware; the server consumes the ticket and sets the
// cookie. `bind` is the digest of a nonce the browser holds: /auth/verify sets that nonce
// as a host-only, HttpOnly, 10-minute `__Host-cn_pod_nonce` cookie on the pod host before the
// round trip and passes its digest on, and the callback takes the ticket only with the cookie's
// own digest, so a ticket opens a session only in the browser that began it. A pod host is a
// name strictly below the zone (never the zone itself, the gateway's or the app's name, or a
// reserved service label). A person who loses push access loses every pod within
// GATEWAY_ACCESS_RECHECK_S, because /auth/verify re-asks the same gate.
// Settings: GATEWAY_POD_ZONE (the zone pods live under; default: the public
// origin's host minus its first label) and GATEWAY_APP_ORIGIN (where a
// browser without a cookie is sent; default `https://app.<zone>`).

import { githubApp, gateRepos, gateMode, gateProblem, repoGate } from "./github-app.js";
import { gateOrgs, parseBoardTeams } from "../lib/gate.mjs";
import { guestAccessFor, guestBoardsOf, guestWhoami, peerGuests } from "./board-guests.js";
import { AGENT_LABEL_RE, agentIdFor, sameHex } from "./util.js";
import { verifyWithAny } from "./keys.js";
import { FRONTENDS_SCHEMA, frontendStoreOp } from "./frontends.js";
import { WEB_FORWARDED, WEB_PROVIDER, WEB_SESSION_SECONDS, buildWebAuth, refusal, webFlowSettings } from "./web-auth.js";
import { admission, admissionState } from "./admission.machine.js";
import { webSession } from "./web-session.machine.js";
import { connection } from "./connection.machine.js";
import { DONE_MS, KEY_RE, PENDING_MS, idempotency, idempotencyState } from "./idempotency.machine.js";
import { step } from "../lib/machine-kit.mjs";
import { PUSH_SCHEMA, pushStoreOp } from "./push.js";
import { PEERS_SCHEMA, peerNextSweep, peerStoreOp, peerSweep } from "../lib/peers/store.mjs";
// Re-exported for the modules that read them from here.
;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tokens (
  id          TEXT PRIMARY KEY,
  hash        TEXT NOT NULL UNIQUE,
  login       TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at  INTEGER,
  -- 1 for a guest's token (GATEWAY_BOARD_GUESTS): it reaches the boards the person is a guest of, nothing else.
  guest       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tokens_login ON tokens (login);
CREATE TABLE IF NOT EXISTS people (
  github_id         INTEGER PRIMARY KEY,
  login             TEXT NOT NULL,
  first_seen        INTEGER NOT NULL,
  last_seen         INTEGER NOT NULL,
  access_ok         INTEGER NOT NULL DEFAULT 1,
  access_detail     TEXT,
  access_checked_at INTEGER,
  -- The admission machine (src/admission.machine.js): since when GitHub could not be asked (null
  -- while it answers), when it may be asked again, and how many times in a row it did not answer.
  access_unknown_since INTEGER,
  access_retry_after   INTEGER,
  access_unknown_n     INTEGER NOT NULL DEFAULT 0,
  -- 1 when the person's last sign-in was as a guest: every gate had refused them (access_ok is 0 with it).
  guest                INTEGER NOT NULL DEFAULT 0
);
-- A board tied to a GitHub team (GATEWAY_BOARD_TEAMS): one row per person and team, holding the
-- same admission columns as \`people\` (src/admission.machine.js), written only from an answer.
CREATE TABLE IF NOT EXISTS team_access (
  login             TEXT NOT NULL,
  team              TEXT NOT NULL,
  access_ok         INTEGER NOT NULL DEFAULT 1,
  access_detail     TEXT,
  access_checked_at INTEGER,
  access_unknown_since INTEGER,
  access_retry_after   INTEGER,
  access_unknown_n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (login, team)
);
-- The pod gate's single-use tickets (hashed), swept by the alarm.
CREATE TABLE IF NOT EXISTS pod_tickets (
  hash        TEXT PRIMARY KEY,
  host        TEXT NOT NULL,
  login       TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
-- Connected services (src/connect.js): one in-flight start per state (hashed,
-- single use, swept by the alarm), and one row per (login, server name)
-- whose value is AES-GCM ciphertext under the HKDF of GATEWAY_CONNECT_KEY,
-- beside a NON-secret summary (JSON: the issuer's account, the workspaces the
-- credential covers, where to manage them). The two \`workspace\` columns are
-- no longer written: they stay so the previous release still runs on this
-- data (a rollback), and the constructor copied any value into \`summary\`.
-- connect_versions: a per-login counter, bumped on every change of that
-- person's connections, that the broker's long-poll waits on.
CREATE TABLE IF NOT EXISTS connect_states (
  hash        TEXT PRIMARY KEY,
  login       TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  name        TEXT NOT NULL,
  verifier    TEXT NOT NULL,
  workspace   TEXT,
  expires_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  login       TEXT NOT NULL,
  name        TEXT NOT NULL,
  github_id   INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  blob        TEXT NOT NULL,
  expires_at  INTEGER,
  workspace   TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  summary     TEXT,
  -- The person's connect version at the write that made the row what it is: a refresh, a
  -- disconnect or a replace that read an older one writes nothing (src/connection.machine.js).
  generation  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (login, name)
);
-- The revoke outbox: a credential whose row is gone (disconnected, replaced, refused) but which the
-- issuer may still honour. Written in the SAME statement batch that removes the row, drained by
-- the connect routes at once and by the alarm until the issuer took it. \`blob\` is the sealed
-- value (this object cannot read it); \`next_at\` is when it is due (a claim moves it out by a lease).
CREATE TABLE IF NOT EXISTS revocations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  login       TEXT NOT NULL,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  blob        TEXT NOT NULL,
  tries       INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS revocations_due ON revocations (next_at);
CREATE INDEX IF NOT EXISTS revocations_login ON revocations (login, name);
-- asked: when a person last wrote to one of their own agents on a board (GET /broker/asked wakes a sleeping pod by it).
CREATE TABLE IF NOT EXISTS asked (
  login       TEXT PRIMARY KEY,
  at          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connect_versions (
  login       TEXT PRIMARY KEY,
  version     INTEGER NOT NULL
);
-- connect_refusals: when a service last said this person's team has no access
-- to it (the connection was cleared then). GET /connect marks the row
-- \`access: "refused"\` for CONNECT_REFUSAL_MS, so the app shows the service as
-- unavailable instead of sending the person to fail there again; after that the
-- row is forgotten and a team that was granted access can try again. A new
-- connection clears it. Not secret: a login, a name and a time.
CREATE TABLE IF NOT EXISTS connect_refusals (
  login       TEXT NOT NULL,
  name        TEXT NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (login, name)
);
-- rate_hits: one row per counted action (key = "<action>:<login>"), kept for
-- the window the caller names; a limit is asked with the op \`rate_hit\`.
CREATE TABLE IF NOT EXISTS rate_hits (
  key         TEXT NOT NULL,
  at          INTEGER NOT NULL,
  -- When the row stops counting (its window's end): the alarm sweeps what is past it.
  until       INTEGER
);
CREATE INDEX IF NOT EXISTS rate_hits_key ON rate_hits (key, at);
-- idempotency: one row per (caller, workflow, Idempotency-Key), its id the hash of the three (no
-- login or key is kept as written). state: pending while the first request launches, done once it
-- has a result (status and body, answered again to a repeat). Past expires_at the row is no row;
-- the alarm sweeps it (src/idempotency.machine.js).
CREATE TABLE IF NOT EXISTS idempotency (
  id          TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  status      INTEGER,
  body        TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
`;

// A store created before the summary existed: the column added, and a
// workspace an earlier start chose carried over as the one workspace the
// connection covers (its id is all that was known, so it is the label too).
// A store from before the generation gets that column too, every row at 0 (older than any
// version the person's counter has handed out since), so nothing existing is invalidated.
function migrateConnections(sql) {
  const cols = sql.exec("SELECT name FROM pragma_table_info('connections')").toArray().map((c) => c.name);
  if (!cols.includes("summary")) {
    sql.exec("ALTER TABLE connections ADD COLUMN summary TEXT");
    sql.exec(
      "UPDATE connections SET summary = json_object('workspaces', json_array(json_object('id', workspace, 'label', workspace))) WHERE workspace IS NOT NULL AND workspace != ''",
    );
  }
  if (!cols.includes("generation")) sql.exec("ALTER TABLE connections ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
}

// A store from before the admission machine: its three columns, every person in the state their
// stored answer says (the clock decides the rest).
function migratePeople(sql) {
  const cols = sql.exec("SELECT name FROM pragma_table_info('people')").toArray().map((c) => c.name);
  if (!cols.includes("access_unknown_since")) sql.exec("ALTER TABLE people ADD COLUMN access_unknown_since INTEGER");
  if (!cols.includes("access_retry_after")) sql.exec("ALTER TABLE people ADD COLUMN access_retry_after INTEGER");
  if (!cols.includes("access_unknown_n")) sql.exec("ALTER TABLE people ADD COLUMN access_unknown_n INTEGER NOT NULL DEFAULT 0");
}

// A store from before guests: the flag on the person and on each token, every existing row a member's.
function migrateGuests(sql) {
  for (const table of ["tokens", "people"]) {
    const cols = sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name);
    if (!cols.includes("guest")) sql.exec(`ALTER TABLE ${table} ADD COLUMN guest INTEGER NOT NULL DEFAULT 0`);
  }
}

// A store from before rate rows said how long they count: every existing row is kept an hour
// (longer than any window a caller asks for), then swept like the rest.
function migrateRateHits(sql) {
  const cols = sql.exec("SELECT name FROM pragma_table_info('rate_hits')").toArray().map((c) => c.name);
  if (cols.includes("until")) return;
  sql.exec("ALTER TABLE rate_hits ADD COLUMN until INTEGER");
  sql.exec("UPDATE rate_hits SET until = at + 3600000 WHERE until IS NULL");
}

/** What a `people` row says of admission, for a query that joins it as `alias`. */
export const accessColumns = (alias = "p") =>
  ["access_ok", "access_checked_at", "access_unknown_since", "access_retry_after", "access_unknown_n"].map((c) => `${alias}.${c}`).join(", ");

/**
 * Where the Auth object finds the code that revokes a credential at its issuer. src/connect.js
 * (which imports this module) sets `settle` when it loads: the alarm, which runs in this object,
 * uses it to drain the outbox with the same function the connect routes use.
 */
export const outbox = { settle: null };
const REVOKE_LEASE_MS = 2 * 60 * 1000;
// A revoke is due this long after it is queued: the request that queued it tries it first (by id),
// and the alarm is the net under that attempt, not a second runner racing it.
const REVOKE_GRACE_MS = 10_000;
const REVOKE_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
const REVOKE_BATCH = 10;

/** The longest a broker read may be held open for a change (GET /broker/connections?wait=). */
const CONNECT_WAIT_MAX_MS = 25_000;
/** How long a service's "your team has no access" is kept (connect_refusals): a day, then the person may try again. */
const CONNECT_REFUSAL_MS = 24 * 60 * 60 * 1000;

export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The pod cookie's name: host-only (no Domain attribute), so each pod hostname holds its own, and
 * `__Host-` prefixed so a browser accepts it only as written by that exact host over HTTPS with
 * Path=/ and no Domain: a page on a sibling hostname (another pod) cannot plant one by setting a
 * cookie for the parent domain.
 */
const POD_COOKIE = "__Host-cn_pod";
const POD_COOKIE_MAX_AGE_S = 12 * 60 * 60;
const WEB_SIGN_IN_MS = WEB_SESSION_SECONDS * 1000;
const POD_TICKET_TTL_MS = 60_000;
const POD_TICKET_SHAPE = /^cpt_[A-Za-z0-9_-]{43}$/;
/**
 * The pod sign-in's own cookie: set on the pod host by the gate's redirect to the app, read back at the
 * callback. Host-only (`__Host-`), HttpOnly, short-lived. The ticket the app asks for carries a digest of
 * the value (`bind`), and the callback takes a ticket only with the cookie that digest names, so a ticket
 * an attacker minted for their own account opens nothing in a browser that did not begin that sign-in.
 */
const POD_NONCE_COOKIE = "__Host-cn_pod_nonce";
const POD_NONCE_MAX_AGE_S = 10 * 60;
const POD_NONCE_SHAPE = /^[a-f0-9]{32}$/;
const POD_BIND_SHAPE = /^[a-f0-9]{64}$/;
/** The pod-host path Traefik sends to this server unauthenticated; `/.cn/auth/<x>` is `/auth/pod/<x>` here. */
const POD_PATH_PREFIX = "/.cn/auth";

export class AuthError extends Error {
  constructor(status, code, detail) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256(s) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
function randomToken() {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return "cbt_" + btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomId() {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return "t" + hex(a);
}
function randomTicket() {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return "cpt_" + b64u(a);
}
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
};
const enc = new TextEncoder();
async function hmacHex(keyText, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function cookieValue(request, name) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=").trim();
  }
  return "";
}

// ---- the pod gate ----------------------------------------------------------------

const hostOf = (u) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The pod gate's settings: the zone pods live under and the app a browser is sent to sign in. */
export function podSettings(env) {
  const gatewayHost = hostOf(env.GATEWAY_PUBLIC_ORIGIN || "");
  const zone = String(env.GATEWAY_POD_ZONE || "").trim().toLowerCase().replace(/\.$/, "") || gatewayHost.split(".").slice(1).join(".");
  const appOrigin = String(env.GATEWAY_APP_ORIGIN || "").trim().replace(/\/+$/, "") || (zone ? `https://app.${zone}` : "");
  return { zone, appOrigin, appHost: hostOf(appOrigin), gatewayHost, configured: !!(zone && appOrigin) };
}

/**
 * The first label of a name under the zone that is never a pod's: the project's own service names. A
 * pod's hostnames come from templates this server does not read (`hostnames` in the fleet), so this is
 * not a list of what a pod may be called, only of what it is certainly not.
 */
const NOT_A_POD_LABEL = new Set(["api", "app", "www", "gateway", "auth", "mail", "admin"]);

/**
 * A pod host under the zone (a port stripped, lowercased), or null. It is strictly BELOW the zone (never
 * the zone itself) and never the gateway's own host, the app's own host or a service name of the project
 * (`NOT_A_POD_LABEL`), because the gate sets a cookie that signs a person in to whatever name it is given.
 */
function podHost(pod, raw) {
  const h = String(raw ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  if (!pod.zone || !HOST_RE.test(h)) return null;
  if (!h.endsWith(`.${pod.zone}`)) return null;
  if (h === pod.gatewayHost || h === pod.appHost) return null;
  if (NOT_A_POD_LABEL.has(h.slice(0, -(pod.zone.length + 1)).split(".").at(-1))) return null;
  return h;
}

// The cookie's key: derived from the broker secret with its own domain, so a
// cookie can never pass as a broker capability or the reverse.
const podKey = (secret) => hmacHex(secret, "factory-pod-auth");

/** `v1.<base64url {host, login, id, exp}>.<hmac hex>` -- the `__Host-cn_pod` value. Signed under the current secret alone. */
export async function mintPodCookie(env, { host, login, github_id, exp }) {
  const payload = b64u(enc.encode(JSON.stringify({ host, login, id: github_id, exp })));
  return `v1.${payload}.${await hmacHex(await podKey(env.GATEWAY_BROKER_SECRET), `pod-cookie-v1\n${payload}`)}`;
}

/**
 * The person a cookie admits on `host` right now, or null (bad signature, another host, expired). The
 * signature may be under the secret or, during a rotation, the previous one (src/keys.js).
 */
export async function readPodCookie(env, value, host, now = Date.now()) {
  const m = /^v1\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(String(value ?? ""));
  if (!m || !env.GATEWAY_BROKER_SECRET) return null;
  const signed = await verifyWithAny(env, async (secret) => sameHex(m[2], await hmacHex(await podKey(secret), `pod-cookie-v1\n${m[1]}`)), "pod-cookie");
  if (signed === null) return null;
  let claims;
  try {
    claims = JSON.parse(unb64u(m[1]));
  } catch {
    return null;
  }
  if (!claims || claims.host !== host || !LOGIN_RE.test(String(claims.login ?? "")) || !Number.isInteger(claims.id)) return null;
  if (!Number.isFinite(claims.exp) || claims.exp <= now) return null;
  return { login: claims.login, github_id: claims.id, exp: claims.exp };
}

const podCookieHeader = (value, maxAgeS) => `${POD_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
const podNonceCookie = (value, maxAgeS) => `${POD_NONCE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
/** What a pod ticket is bound to: a digest of the nonce cookie's value, under its own domain. */
const podBind = (nonce) => sha256(`pod-nonce-v1\n${nonce}`);
/** How a ticket's `host` column names a pod ticket: the host, then the digest of the nonce cookie it was asked for. */
const podTicketKey = (host, bind) => `${host}|${bind}`;

/** A same-host path to land on after the callback, or `/`: never another origin. */
function safePodPath(next) {
  const s = typeof next === "string" ? next : "";
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || /[\u0000-\u001f]/.test(s)) return "/";
  if (s === POD_PATH_PREFIX || s.startsWith(`${POD_PATH_PREFIX}/`)) return "/";
  return s;
}

// The server's GitHub settings, from the Worker's bindings.
export function githubSettings(env) {
  const list = (v) => String(v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const orgs = gateOrgs(env.GATEWAY_GITHUB_ORG);
  return {
    mode: env.GATEWAY_AUTH === "github" ? "github" : "open",
    // The server refuses to start without a usable gate (lib/serve.mjs); a Worker run any other way
    // fails closed on the same question: no sign-in, no token, no admission while this is set.
    gateProblem: env.GATEWAY_AUTH === "github" ? gateProblem(env) : null,
    repos: gateRepos(env),
    recheckMs: Math.max(10, Number(env.GATEWAY_ACCESS_RECHECK_S) || 600) * 1000,
    // How long GitHub being unreachable may stand in for an answer before a person is shut out.
    unknownMs: Math.max(1000, Number(env.GATEWAY_ACCESS_UNKNOWN_MS) || 24 * 60 * 60 * 1000),
    clientId: env.GATEWAY_GITHUB_CLIENT_ID || "",
    // The OAuth app's client secret, for the redirect (web) flow only: the code
    // GitHub sends back is exchanged with it. Never in a config response.
    clientSecret: env.GATEWAY_GITHUB_CLIENT_SECRET || "",
    api: (env.GATEWAY_GITHUB_API || "https://api.github.com").replace(/\/+$/, ""),
    url: (env.GATEWAY_GITHUB_URL || "https://github.com").replace(/\/+$/, ""),
    // The organisations that admit a person (any one); `org` is the same list as the text it was written as.
    orgs,
    org: orgs.join(","),
    // board name -> the teams whose members may use it (GATEWAY_BOARD_TEAMS, lib/gate.mjs).
    boardTeams: parseBoardTeams(env.GATEWAY_BOARD_TEAMS).boards,
    users: list(env.GATEWAY_GITHUB_USERS),
    ttlDays: Math.min(365, Math.max(1, Number(env.GATEWAY_TOKEN_TTL_DAYS) || 30)),
  };
}

/**
 * Whether the server runs GitHub's device flow for a client that cannot (GATEWAY_DEVICE_FLOW, on unless it
 * says off). It also needs the OAuth app's client id. The flow is open to anyone who can reach the server,
 * so a deployment nobody signs in to from a CLI turns it off.
 */
function deviceFlowOn(env) {
  return !/^(0|false|off|no)$/i.test(String(env.GATEWAY_DEVICE_FLOW ?? "").trim());
}

// Who a GitHub token belongs to, and whether that login may use this server.
async function githubIdentity(gh, githubToken) {
  if (typeof githubToken !== "string" || githubToken.length < 4) {
    throw new AuthError(400, "bad_request", "github_token is required");
  }
  const headers = {
    authorization: `Bearer ${githubToken}`,
    accept: "application/vnd.github+json",
    "user-agent": "gateway",
    "x-github-api-version": "2022-11-28",
  };
  let res;
  try {
    res = await fetch(`${gh.api}/user`, { headers });
  } catch (e) {
    throw new AuthError(502, "github_unreachable", `could not reach GitHub: ${e.message}`);
  }
  if (res.status === 401) throw new AuthError(401, "github_token_invalid", "GitHub did not accept that token");
  if (!res.ok) throw new AuthError(502, "github_error", `GitHub answered ${res.status} to GET /user`);
  const user = await res.json();
  const login = String(user.login ?? "");
  if (!LOGIN_RE.test(login) || !Number.isInteger(user.id)) {
    throw new AuthError(502, "github_error", "GitHub returned no usable login");
  }
  const who = { login: login.toLowerCase(), github_id: user.id };
  if (gh.users.length && !gh.users.includes(login.toLowerCase())) {
    throw refused(new AuthError(403, "not_allowed", `${login} is not in this server's user list`), who);
  }
  if (gh.orgs.length) {
    // A member of any one of the listed organisations is in.
    let member = false;
    let certain = true;
    for (const org of gh.orgs) {
      const m = await fetch(`${gh.api}/user/memberships/orgs/${encodeURIComponent(org)}`, { headers });
      // GitHub said "not a member" (404) or answered: any other status (an outage, a token without the scope) is not an answer.
      if (!m.ok && m.status !== 404) certain = false;
      if (m.ok && (await m.json()).state === "active") {
        member = true;
        break;
      }
    }
    if (!member) {
      const which = gh.orgs.length === 1 ? `the ${gh.orgs[0]} organization` : `any of the ${gh.orgs.join(", ")} organizations`;
      const e = new AuthError(403, "not_in_org", `${login} is not an active member of ${which} (the token needs the read:org scope)`);
      throw certain ? refused(e, who) : e;
    }
  }
  return who;
}

// A gate said no, definitely (never "could not ask"): the error carries who was refused, so that a login the
// operator named a guest of a board can be let in as one (`admit`). Anything else is not a refusal and no
// login is let in on it.
function refused(error, who) {
  error.refusedBy = who;
  return error;
}

// Who a GitHub token is and whether they may sign in: a member (every gate says yes), a guest (every gate
// is asked, one DEFINITELY says no, and the setting names the login a guest of at least one board), or an
// error. A person the gates admit is never a guest, and a gate that could not be asked never makes one.
async function admit(env, gh, githubToken) {
  try {
    const who = await githubIdentity(gh, githubToken);
    const a = await repoAccess(env, gh, who.login);
    if (a.ok) return { who, a, guest: false };
    if (a.unanswered) throw Object.assign(new AuthError(502, "github_unreachable", a.detail), { unanswered: true, who });
    throw refused(new AuthError(403, "no_repo_access", `${who.login} has no push access to ${gh.repos.join(" or ")} (${a.detail})`), who);
  } catch (e) {
    if (e instanceof AuthError && e.refusedBy && guestBoardsOf(env, e.refusedBy.login).length) {
      return { who: e.refusedBy, a: { ok: true, detail: null }, guest: true };
    }
    // Not named for a board here: a peer's team may still give them one (asked now, kept nowhere: this can run inside the
    // sign-in store, which cannot call itself; the first request of the token asks again and keeps the answer).
    if (e instanceof AuthError && e.refusedBy && (await peerGuests.admits(env, e.refusedBy.login))) {
      return { who: e.refusedBy, a: { ok: true, detail: null }, guest: true };
    }
    throw e;
  }
}


// Was this GitHub token issued to THIS server's OAuth client? `GET /user` answers for a token of any
// app the person ever authorised, or a personal one, so identity alone would turn every such token
// into a 30-day gateway token. GitHub's "check a token" endpoint (POST /applications/{client_id}/token,
// basic auth client_id:client_secret) names the app a token belongs to; anything but this client's
// is refused. The device and web flows never need it: their token comes out of this client's own
// exchange. Without the client secret the question cannot be asked and the exchange stays as it was
// (set GATEWAY_GITHUB_CLIENT_SECRET to close it).
async function requireOwnClientToken(gh, githubToken) {
  if (!gh.clientId || !gh.clientSecret) return;
  if (typeof githubToken !== "string" || githubToken.length < 4) throw new AuthError(400, "bad_request", "github_token is required");
  const foreign = () => new AuthError(403, "github_token_foreign", "that GitHub token was not issued to this server's sign-in app; sign in with `hq login` (the device flow)");
  let res;
  try {
    res = await fetch(`${gh.api}/applications/${encodeURIComponent(gh.clientId)}/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${gh.clientId}:${gh.clientSecret}`)}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "gateway",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ access_token: githubToken }),
    });
  } catch (e) {
    throw new AuthError(502, "github_unreachable", `could not reach GitHub: ${e.message}`);
  }
  // 404 and 422: GitHub knows no such token for this app (another app's, revoked, or not a token).
  if (res.status === 404 || res.status === 422) throw foreign();
  if (!res.ok) throw new AuthError(502, "github_error", `GitHub answered ${res.status} checking which app issued the token (is GATEWAY_GITHUB_CLIENT_SECRET this client's?)`);
  const body = await res.json().catch(() => null);
  if (String(body?.app?.client_id ?? "") !== gh.clientId) throw foreign();
}

// The repository gate, when configured. Returns {ok, detail} or throws when the
// gate cannot be evaluated at all.
async function repoAccess(env, gh, login) {
  if (!gh.repos.length) return { ok: true, detail: null };
  const app = githubApp(env);
  if (!app) throw new AuthError(500, "misconfigured", "GATEWAY_GITHUB_REPOS needs a GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)");
  return repoGate(app, gh.repos, login, gateMode(env));
}

// The token store. Only the Worker calls it, never a client directly.
export class Auth {
  constructor(state, env) {
    this.state = state;
    this.env = env ?? {};
    this.sql = state.storage.sql;
    this.state.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA);
      this.sql.exec(FRONTENDS_SCHEMA);
      this.sql.exec(PEERS_SCHEMA);
      this.sql.exec(PUSH_SCHEMA);
      migrateConnections(this.sql);
      migratePeople(this.sql);
      migrateGuests(this.sql);
      migrateRateHits(this.sql);
      // A restart with a revoke still owed (or a token about to expire) arms the alarm again.
      await this.armSweep();
    });
    // Long-poll resolvers per login (GET /broker/connections?since=&wait=), in memory only.
    this.connectWaiters = new Map();
  }

  // Upserts the person and inserts one hashed token for them; returns the row and the token.
  // `a.guest`: the person was refused by every gate and is named a guest of a board: their row says
  // refused (so the pod gate, the hooks they made and every other credential of theirs that asks the
  // gates agree with that), the tokens they held as a member end, and the token minted is a guest's.
  async mint(a, now = Date.now()) {
    this.rows("DELETE FROM tokens WHERE expires_at <= ?", now);
    if (a.guest) {
      this.rows(
        `INSERT INTO people (github_id, login, first_seen, last_seen, access_ok, access_detail, access_checked_at, guest)
         VALUES (?, ?, ?, ?, 0, ?, ?, 1)
         ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, last_seen = excluded.last_seen, access_ok = 0,
           access_detail = excluded.access_detail, access_checked_at = excluded.access_checked_at,
           access_unknown_since = NULL, access_retry_after = NULL, access_unknown_n = 0, guest = 1`,
        a.github_id,
        a.login,
        now,
        now,
        a.access_detail ?? "refused by this gateway's gates; signed in as a guest",
        now,
      );
      this.rows("UPDATE tokens SET revoked_at = ? WHERE github_id = ? AND guest = 0 AND revoked_at IS NULL", now, a.github_id);
    } else {
      this.rows(
        `INSERT INTO people (github_id, login, first_seen, last_seen, access_ok, access_detail, access_checked_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, last_seen = excluded.last_seen,
           access_ok = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_ok ELSE 1 END,
           access_detail = COALESCE(excluded.access_detail, people.access_detail),
           access_checked_at = COALESCE(excluded.access_checked_at, people.access_checked_at),
           access_unknown_since = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_unknown_since ELSE NULL END,
           access_retry_after = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_retry_after ELSE NULL END,
           access_unknown_n = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_unknown_n ELSE 0 END,
           guest = CASE WHEN excluded.access_checked_at IS NULL THEN people.guest ELSE 0 END`,
        a.github_id,
        a.login,
        now,
        now,
        a.access_detail ?? null,
        a.access_checked ? now : null,
      );
    }
    const token = randomToken();
    const row = {
      id: randomId(),
      login: a.login,
      github_id: a.github_id,
      agent: a.agent,
      created_at: now,
      expires_at: now + a.ttl_days * DAY_MS,
    };
    this.rows(
      "INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at, guest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.id,
      await sha256(token),
      row.login,
      row.github_id,
      row.agent,
      row.created_at,
      row.expires_at,
      a.guest ? 1 : 0,
    );
    await this.armSweep(now);
    return { token, ...row, ...(a.guest ? { guest: true } : {}) };
  }

  // The web sign-in's Better Auth, built on first use; null while the flow is off.
  async webAuth() {
    this.ba ??= (async () => {
      const gh = githubSettings(this.env);
      return buildWebAuth({ env: this.env, sql: this.sql, gh, pod: podSettings(this.env), admit: webAdmit(this.env, gh) });
    })();
    const building = this.ba;
    // A build that failed (a storage error at the first request) is tried again by the next one.
    building.catch(() => {
      if (this.ba === building) this.ba = null;
    });
    return building;
  }

  // Forwarded Better Auth paths and the bridge (the object's fetch, for a URL under /auth/).
  async webFetch(request, url) {
    const ba = await this.webAuth();
    if (!ba) return fail(501, "web_flow_off", "this server has no web sign-in (GATEWAY_GITHUB_CLIENT_ID, GATEWAY_GITHUB_CLIENT_SECRET, GATEWAY_BROKER_SECRET)");
    if (url.pathname === "/auth/session" && request.method === "POST") return this.bridge(request);
    if (!WEB_FORWARDED.has(`${request.method} ${url.pathname}`)) return fail(404, "not_found", "not found");
    const response = await ba.handler(request);
    await this.armSweep();
    return response;
  }

  // Better Auth's session in, a gateway token out. The GitHub token Better Auth kept is
  // checked once more (the same gates as every sign-in), used for that and blanked; the
  // session is deleted either way, so it is good for exactly one exchange.
  async bridge(request) {
    const ba = await this.webAuth();
    const session = await ba.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return fail(401, "no_session", "no sign-in in progress; sign in again");
    // The claim: the session row goes in one statement, BEFORE anything else is awaited, so of any
    // number of requests presenting this session exactly one gets the row (src/web-session.machine.js).
    // The others are refused here and touch nothing: the winner is still using the GitHub token.
    const taken = this.rows('DELETE FROM "session" WHERE "id" = ? RETURNING "id"', session.session.id);
    if (!step(webSession, taken.length ? "pending" : "spent", "claim").ok) return fail(401, "no_session", "no sign-in in progress; sign in again");
    const userId = session.user.id;
    const [acct] = this.rows('SELECT "accountId", "accessToken" FROM "account" WHERE "userId" = ? AND "providerId" = ?', userId, WEB_PROVIDER);
    const spent = () => {
      this.rows('DELETE FROM "session" WHERE "userId" = ?', userId);
      this.rows('UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL WHERE "userId" = ?', userId);
      const now = new Date().toISOString();
      this.rows('DELETE FROM "verification" WHERE "expiresAt" <= ?', now);
      this.rows('DELETE FROM "session" WHERE "expiresAt" <= ?', now);
    };
    try {
      if (!acct?.accessToken) return fail(401, "no_session", "no sign-in in progress; sign in again");
      let body = {};
      try {
        body = (await request.json()) ?? {};
      } catch {
        // an empty body is a person's own token
      }
      if (body.agent !== undefined && !AGENT_LABEL_RE.test(String(body.agent))) {
        return fail(400, "bad_agent", "agent is a label of letters, digits, _ and -, at most 64");
      }
      const gh = githubSettings(this.env);
      return Response.json(await mintForGithubToken(this.env, gh, acct.accessToken, body.agent, (m) => this.mint(m)), { status: 201 });
    } catch (e) {
      if (e instanceof AuthError) return fail(e.status, e.code, e.message);
      return internalError("session", e);
    } finally {
      spent();
    }
  }

  // The person's connections version (0 before any change).
  connectVersion(login) {
    const [row] = this.rows("SELECT version FROM connect_versions WHERE login = ?", String(login ?? ""));
    return row ? row.version : 0;
  }

  // A change to the person's connections: the version moves and every read held open for them answers.
  connectBump(login) {
    const [row] = this.rows(
      "INSERT INTO connect_versions (login, version) VALUES (?, 1) ON CONFLICT (login) DO UPDATE SET version = version + 1 RETURNING version",
      login,
    );
    const waiters = this.connectWaiters.get(login);
    if (waiters) {
      this.connectWaiters.delete(login);
      for (const w of waiters) w();
    }
    return row.version;
  }

  rows(q, ...p) {
    return this.sql.exec(q, ...p).toArray();
  }

  // ---- idempotency: a request carrying a key is handled once (src/idempotency.machine.js) -----

  // `idem_begin`: the first request with this key runs (`action: run`, with the `nonce` that is
  // the only thing that may finish or give back its row), one that arrives meanwhile waits
  // (`wait`), one that arrives after the first has a result is answered with it (`replay`).
  // `idem_finish` stores the result, `idem_fail` forgets the key (the launch failed: a retry runs).
  // Everything after the hash is synchronous, so a begin reads and writes the row with nothing
  // between; finish and fail name the state and the nonce they move from in their WHERE clause.
  async idempotencyOp(a, now) {
    const key = typeof a.key === "string" ? a.key : "";
    if (!KEY_RE.test(key) || typeof a.login !== "string" || !a.login || typeof a.workflow !== "string" || !a.workflow) return { ok: false, error: "bad_key" };
    const id = await sha256(`${a.login}\0${a.workflow}\0${key}`);
    const [row] = this.rows("SELECT state, nonce, status, body, expires_at FROM idempotency WHERE id = ?", id);
    const state = idempotencyState(row, now);
    if (a.op === "idem_begin") {
      // A row past its time is forgotten (the machine's `expire`), then the key is free.
      if (row && state === "absent") this.rows("DELETE FROM idempotency WHERE id = ? AND nonce = ?", id, row.nonce);
      const moved = step(idempotency, state, "begin");
      if (!moved.ok) return { ok: false, error: moved.reason };
      if (moved.effects.includes("replay")) return { ok: true, action: "replay", status: row.status, body: row.body };
      if (moved.effects.includes("refuse-in-progress")) return { ok: true, action: "wait" };
      const nonce = randomId();
      this.rows("INSERT INTO idempotency (id, state, nonce, created_at, expires_at) VALUES (?, 'pending', ?, ?, ?)", id, nonce, now, now + PENDING_MS);
      return { ok: true, action: "run", nonce };
    }
    const nonce = String(a.nonce ?? "");
    if (a.op === "idem_finish") {
      if (!step(idempotency, state, "finish").ok) return { ok: false, error: "not-pending" };
      const body = typeof a.body === "string" ? a.body.slice(0, 32768) : "";
      const done = this.rows(
        "UPDATE idempotency SET state = 'done', status = ?, body = ?, expires_at = ? WHERE id = ? AND state = 'pending' AND nonce = ? AND expires_at > ? RETURNING id",
        Number(a.status) || 200,
        body,
        now + DONE_MS,
        id,
        nonce,
        now,
      );
      if (done.length) await this.armSweep(now);
      return { ok: done.length === 1 };
    }
    if (a.op === "idem_fail") {
      if (!step(idempotency, state, "fail").ok) return { ok: false, error: "not-pending" };
      const gone = this.rows("DELETE FROM idempotency WHERE id = ? AND state = 'pending' AND nonce = ? RETURNING id", id, nonce);
      return { ok: gone.length === 1 };
    }
    return { ok: false, error: "unknown_op" };
  }

  // ---- the alarm: one clock for everything that expires or is owed ---------------------

  // The earliest moment something here needs the alarm: a row to expire (a pod ticket, a connect
  // state, a token, a board frontend's ticket or session, a rate row) or a revoke due. Every table
  // that expires is listed here and swept by `alarm`, so none depends on traffic to be cleaned.
  nextSweep() {
    // One question per table: the SQL engine of the object limits how many a single compound
    // query may hold.
    const asks = [
      "SELECT MIN(expires_at) + 1000 AS at FROM pod_tickets",
      "SELECT MIN(expires_at) + 1000 AS at FROM connect_states",
      "SELECT MIN(expires_at) + 1000 AS at FROM tokens",
      "SELECT MIN(expires_at) + 1000 AS at FROM frontend_tickets",
      "SELECT MIN(expires_at) + 1000 AS at FROM frontend_sessions",
      "SELECT MIN(until) + 1000 AS at FROM rate_hits",
      "SELECT MIN(expires_at) + 1000 AS at FROM idempotency",
      "SELECT MIN(next_at) AS at FROM revocations",
    ];
    let first = null;
    for (const q of asks) {
      const at = this.rows(q)[0]?.at;
      if (at != null && (first === null || at < first)) first = at;
    }
    const peers = peerNextSweep(this);
    if (peers !== null && (first === null || peers < first)) first = peers;
    const web = this.nextWebSignInSweep();
    return web !== null && (first === null || web < first) ? web : first;
  }

  // ---- the web sign-in's leftovers (Better Auth's tables, created on first use) ---------

  webTablesExist() {
    return this.rows("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'verification', 'account')")[0].n === 3;
  }

  // The first moment a Better Auth session or verification expires (they hold ISO dates), or when an
  // abandoned sign-in's GitHub token is due to go: the sign-in's session lifetime past its last write.
  nextWebSignInSweep() {
    if (!this.webTablesExist()) return null;
    const dates = [
      this.rows('SELECT MIN("expiresAt") AS at FROM "session"')[0].at,
      this.rows('SELECT MIN("expiresAt") AS at FROM "verification"')[0].at,
    ]
      .filter((d) => d != null)
      .map((d) => Date.parse(d) + 1000);
    // An account that still holds a GitHub token and has no session: it is blanked once it is a session's lifetime old.
    const held = this.rows(
      'SELECT MIN("updatedAt") AS at FROM "account" WHERE "accessToken" IS NOT NULL AND "userId" NOT IN (SELECT "userId" FROM "session")',
    )[0].at;
    if (held != null) dates.push(Date.parse(held) + WEB_SIGN_IN_MS + 1000);
    return dates.length ? Math.min(...dates) : null;
  }

  // What a sign-in leaves when nobody finishes it: the session and verification rows past their time,
  // and the GitHub token Better Auth kept for a person whose session is gone. The bridge does the same
  // on a finished sign-in (`spent`); this is the net for the ones that never reach it. An account written
  // less than a session's lifetime ago may be a sign-in whose callback is still being answered.
  sweepWebSignIn(now) {
    if (!this.webTablesExist()) return;
    const at = new Date(now).toISOString();
    this.rows('DELETE FROM "verification" WHERE "expiresAt" <= ?', at);
    this.rows('DELETE FROM "session" WHERE "expiresAt" <= ?', at);
    this.rows(
      'UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL WHERE "updatedAt" <= ? AND ("accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL) AND "userId" NOT IN (SELECT "userId" FROM "session")',
      new Date(now - WEB_SIGN_IN_MS).toISOString(),
    );
  }

  // Sets the alarm to the next sweep unless an earlier one is already set.
  async armSweep(now = Date.now(), { replace = false } = {}) {
    const at = this.nextSweep();
    if (at == null) return;
    // `replace`: the alarm that just ran is spent, whatever getAlarm still says.
    const cur = replace ? null : await this.state.storage.getAlarm();
    if (cur == null || at < cur) await this.state.storage.setAlarm(Math.max(at, now));
  }

  // ---- connections: the generation and the revoke outbox (src/connection.machine.js) ------

  // ---- admission: the one write that moves a person's state (src/admission.machine.js) -----

  // `a.event` is what the Worker found out (a recheck's answer, or the ceiling passing);
  // `a.expect_checked_at` the answer it was made from. If another request moved the row first
  // this writes nothing and says so, with the row as it is now.
  accessWrite(a, now) {
    return this.writeAccess({ table: "people", where: "github_id = ?", keys: [a.github_id], cols: "github_id, access_detail" }, a, now);
  }

  // The same write for a person's row under one team (`team_access`).
  teamWrite(a, now) {
    return this.writeAccess({ table: "team_access", where: "login = ? AND team = ?", keys: [a.login, a.team], cols: "login, team, access_detail" }, a, now);
  }

  writeAccess({ table, where, keys, cols }, a, now) {
    const [p] = this.rows(`SELECT ${cols}, ${accessColumns(table)} FROM ${table} WHERE ${where}`, ...keys);
    if (!p) return { ok: false, missing: true };
    if (a.expect_checked_at !== undefined && (p.access_checked_at ?? null) !== (a.expect_checked_at ?? null)) return { ok: false, stale: true, row: p };
    const gh = githubSettings(this.env);
    const { state, ctx } = admissionState(p, now, { recheckMs: gh.recheckMs, ceilingMs: gh.unknownMs });
    const moved = step(admission, state, a.event, ctx);
    if (!moved.ok) return { ok: false, refused: moved.reason, state, row: p };
    const detail = a.detail ?? null;
    if (a.event === "recheck_ok") {
      this.rows(`UPDATE ${table} SET access_ok = 1, access_detail = ?, access_checked_at = ?, access_unknown_since = NULL, access_retry_after = NULL, access_unknown_n = 0 WHERE ${where}`, detail, now, ...keys);
    } else if (a.event === "recheck_refused" || a.event === "expire") {
      const why = a.event === "expire" ? "GitHub could not be asked for too long to confirm this person" : detail;
      this.rows(`UPDATE ${table} SET access_ok = 0, access_detail = ?, access_checked_at = ?, access_unknown_since = NULL, access_retry_after = NULL, access_unknown_n = 0 WHERE ${where}`, why, now, ...keys);
    } else if (a.event === "recheck_unanswered") {
      // The last answer stands (a refused person stays refused); GitHub is asked again only after a backoff.
      const n = (p.access_unknown_n ?? 0) + 1;
      const retryAt = now + Math.min(gh.recheckMs, 15_000 * 2 ** (n - 1));
      this.rows(
        `UPDATE ${table} SET access_unknown_since = ?, access_retry_after = ?, access_unknown_n = ? WHERE ${where}`,
        state === "refused" ? null : (p.access_unknown_since ?? now),
        retryAt,
        n,
        ...keys,
      );
    }
    const [row] = this.rows(`SELECT ${cols}, ${accessColumns(table)} FROM ${table} WHERE ${where}`, ...keys);
    return { ok: true, state: moved.state, row };
  }

  revokeBackoff(tries) {
    const base = Math.max(100, Number(this.env.GATEWAY_REVOKE_RETRY_MS) || 60_000);
    return Math.min(REVOKE_BACKOFF_CAP_MS, base * 2 ** Math.max(0, tries - 1));
  }

  // The credential of a row goes into the outbox, due now. Returns its id.
  enqueueRevocation(login, name, kind, blob, now) {
    const [r] = this.rows("INSERT INTO revocations (login, name, kind, blob, tries, next_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?) RETURNING id", login, name, kind, blob, now + REVOKE_GRACE_MS, now);
    return r.id;
  }

  // A consent (a new connection, or a replacement of the one held) or a refresh. A refresh names
  // the generation of the row it was made from and writes only onto that row: anything that moved
  // the row since (a disconnect, a replace, another refresh) has already decided.
  connectPut(a, now) {
    const summary = a.summary && typeof a.summary === "object" ? JSON.stringify(a.summary) : null;
    const [cur] = this.rows("SELECT kind, blob, generation FROM connections WHERE login = ? AND name = ?", a.login, a.name);
    if (a.expect_generation !== undefined) {
      const moved = step(connection, cur && cur.generation === Number(a.expect_generation) ? "refreshing" : "absent", "refresh_done");
      if (!moved.ok) return { ok: false, stale: true };
      let version = 0;
      this.state.storage.transactionSync(() => {
        version = this.connectBump(a.login);
        this.rows(
          "UPDATE connections SET blob = ?, expires_at = ?, summary = ?, updated_at = ?, generation = ? WHERE login = ? AND name = ? AND generation = ?",
          a.blob,
          a.expires_at ?? null,
          summary,
          now,
          version,
          a.login,
          a.name,
          Number(a.expect_generation),
        );
      });
      return { ok: true, version };
    }
    const moved = step(connection, cur ? "connected" : "absent", cur ? "replace" : "consent_done");
    let version = 0;
    let revocation = null;
    this.state.storage.transactionSync(() => {
      if (moved.ok && moved.effects.includes("enqueue-revoke")) revocation = this.enqueueRevocation(a.login, a.name, cur.kind, cur.blob, now);
      version = this.connectBump(a.login);
      // Connected: access is there, whatever it was said to be.
      this.rows("DELETE FROM connect_refusals WHERE login = ? AND name = ?", a.login, a.name);
      this.rows(
        `INSERT INTO connections (login, name, github_id, kind, blob, expires_at, summary, created_at, updated_at, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (login, name) DO UPDATE SET github_id = excluded.github_id, kind = excluded.kind, blob = excluded.blob,
           expires_at = excluded.expires_at, summary = excluded.summary, workspace = NULL, updated_at = excluded.updated_at, generation = excluded.generation`,
        a.login,
        a.name,
        a.github_id,
        a.kind,
        a.blob,
        a.expires_at ?? null,
        summary,
        now,
        now,
        version,
      );
    });
    return { ok: true, version, revocation };
  }

  // A disconnect, or a service's refusal of access (`reason`): the row goes and its credential
  // enters the outbox in one write. With `only_generation` the row goes only if it is still the
  // one the caller saw: a newer connection is not the refusal's to clear.
  connectDelete(a, now) {
    const [cur] = this.rows("SELECT kind, blob, generation FROM connections WHERE login = ? AND name = ?", a.login, a.name);
    if (!cur) return { removed: false, revocation: null };
    if (a.only_generation !== undefined && a.only_generation !== null && cur.generation !== Number(a.only_generation)) return { removed: false, skipped: true, revocation: null };
    const moved = step(connection, "connected", a.reason === "access_refused" ? "access_refused" : "disconnect");
    let revocation = null;
    this.state.storage.transactionSync(() => {
      if (moved.ok && moved.effects.includes("enqueue-revoke")) revocation = this.enqueueRevocation(a.login, a.name, cur.kind, cur.blob, now);
      this.rows("DELETE FROM connections WHERE login = ? AND name = ?", a.login, a.name);
      this.connectBump(a.login);
    });
    return { removed: true, revocation };
  }

  // The outbox ops. A claim moves `next_at` out by a lease, so an attempt that dies with the
  // process is tried again when the lease ends, and two attempts never run at once.
  revokeOp(a, now) {
    if (a.op === "revoke_add") {
      const id = this.enqueueRevocation(a.login, a.name, a.kind, a.blob, now);
      return { id };
    }
    if (a.op === "revoke_claim") {
      const cols = "id, login, name, kind, blob, tries";
      if (a.id !== undefined) return this.rows(`UPDATE revocations SET next_at = ? WHERE id = ? AND next_at <= ? RETURNING ${cols}`, now + REVOKE_LEASE_MS, Number(a.id), now + REVOKE_GRACE_MS)[0] ?? null;
      return this.rows(
        `UPDATE revocations SET next_at = ? WHERE id IN (SELECT id FROM revocations WHERE next_at <= ? ORDER BY next_at LIMIT ?) RETURNING ${cols}`,
        now + REVOKE_LEASE_MS,
        now,
        REVOKE_BATCH,
      );
    }
    if (a.op === "revoke_done") {
      this.rows("DELETE FROM revocations WHERE id = ?", Number(a.id));
      return { ok: true };
    }
    if (a.op === "revoke_failed") {
      const [cur] = this.rows("SELECT tries FROM revocations WHERE id = ?", Number(a.id));
      if (!cur) return { ok: true };
      const moved = step(connection, cur.tries > 0 ? "revoke_failed" : "revoking", "revoke_failed");
      if (!moved.ok) return { ok: false };
      const tries = cur.tries + 1;
      this.rows("UPDATE revocations SET tries = ?, next_at = ? WHERE id = ?", tries, now + this.revokeBackoff(tries), Number(a.id));
      return { ok: true, tries };
    }
    // The people's view: which of their credentials are still valid at the service after a failed revoke.
    return this.rows("SELECT name, MAX(tries) AS tries FROM revocations WHERE login = ? AND tries > 0 GROUP BY name", a.login);
  }

  // Everything due in the outbox, tried now (in this object, the same code the routes run).
  async drainRevocations(now) {
    if (!outbox.settle) return;
    for (const row of this.revokeOp({ op: "revoke_claim" }, now)) {
      try {
        await outbox.settle(this.env, row, async (b) => this.revokeOp(b, Date.now()));
      } catch {
        this.revokeOp({ op: "revoke_failed", id: row.id }, Date.now());
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    // A forwarded browser request (Better Auth's start and callback, the bridge); the
    // Worker's own calls are POSTs of JSON to `https://auth/`.
    if (url.pathname.startsWith("/auth/")) return this.webFetch(request, url);
    const { op, ...a } = await request.json();
    const now = Date.now();
    if (op === "mint") return Response.json(await this.mint(a, now));
    if (op === "verify") {
      const [row] = this.rows(
        `SELECT t.id, t.login, t.github_id, t.agent, t.expires_at, t.guest, p.guest AS person_guest, ${accessColumns("p")}
           FROM tokens t LEFT JOIN people p ON p.github_id = t.github_id
          WHERE t.hash = ? AND t.revoked_at IS NULL AND t.expires_at > ?`,
        await sha256(String(a.token ?? "")),
        now,
      );
      if (!row) return Response.json(null);
      this.rows("UPDATE tokens SET last_used_at = ? WHERE id = ?", now, row.id);
      return Response.json(row);
    }
    if (op === "person") {
      // By account id (the broker's subject, the pod cookie) or by login (a hook names its maker).
      const [row] = a.github_id !== undefined
        ? this.rows(`SELECT github_id, login, first_seen, last_seen, access_detail, guest AS person_guest, ${accessColumns("people")} FROM people WHERE github_id = ?`, a.github_id)
        : this.rows(`SELECT github_id, login, first_seen, last_seen, access_detail, guest AS person_guest, ${accessColumns("people")} FROM people WHERE login = ? ORDER BY last_seen DESC LIMIT 1`, String(a.login ?? "").toLowerCase());
      return row ? Response.json(row) : new Response("no such person", { status: 404 });
    }
    if (op === "access") return Response.json(this.accessWrite(a, now));
    // A board tied to a GitHub team: a person's row for a team (null before the first answer), the first
    // answer written, and every later one moved by the admission machine.
    if (op === "team_get") {
      const [row] = this.rows(`SELECT login, team, access_detail, ${accessColumns("t")} FROM team_access t WHERE login = ? AND team = ?`, a.login, a.team);
      return Response.json(row ?? null);
    }
    if (op === "team_put") {
      this.rows(
        `INSERT OR REPLACE INTO team_access (login, team, access_ok, access_detail, access_checked_at, access_unknown_since, access_retry_after, access_unknown_n)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0)`,
        a.login,
        a.team,
        a.ok ? 1 : 0,
        a.detail ?? null,
        now,
      );
      return Response.json({ ok: true });
    }
    if (op === "team_access") return Response.json(this.teamWrite(a, now));
    if (op === "list") {
      return Response.json(
        this.rows(
          "SELECT id, agent, created_at, expires_at, last_used_at FROM tokens WHERE login = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at",
          a.login,
          now,
        ),
      );
    }
    if (op === "revoke_agents") {
      // Every live token of the person's agents (`<login>.<name>`). The person's own tokens stay: they are how
      // the person says this, and `logout` ends each of them.
      const done = this.rows(
        "UPDATE tokens SET revoked_at = ? WHERE login = ? AND agent != login AND revoked_at IS NULL AND expires_at > ? RETURNING id",
        now,
        a.login,
        now,
      );
      return Response.json({ revoked: done.length });
    }
    if (op === "revoke") {
      const done = this.rows(
        "UPDATE tokens SET revoked_at = ? WHERE id = ? AND login = ? AND revoked_at IS NULL RETURNING id",
        now,
        a.id,
        a.login,
      );
      return Response.json({ revoked: done.length === 1 });
    }
    // The pod gate's ticket: minted for one host and one person, hashed at
    // rest, swept by the alarm once expired.
    if (op === "ticket") {
      this.rows("DELETE FROM pod_tickets WHERE expires_at <= ?", now);
      const ticket = randomTicket();
      const expires_at = now + (Number(a.ttl_ms) || POD_TICKET_TTL_MS);
      this.rows("INSERT INTO pod_tickets (hash, host, login, github_id, expires_at) VALUES (?, ?, ?, ?, ?)", await sha256(ticket), a.host, a.login, a.github_id, expires_at);
      if ((await this.state.storage.getAlarm()) == null) await this.state.storage.setAlarm(expires_at + 1000);
      return Response.json({ ticket, expires_at });
    }
    // Consumed on the first presentation, whatever the outcome: a ticket for
    // another host is spent, not kept for the right one.
    if (op === "ticket_take") {
      const [row] = this.rows("DELETE FROM pod_tickets WHERE hash = ? RETURNING host, login, github_id, expires_at", await sha256(String(a.ticket ?? "")));
      // `host_prefix` is for a socket ticket, whose host also names the agent that asked.
      const matches = typeof a.host_prefix === "string" && a.host_prefix ? row?.host.startsWith(a.host_prefix) : row?.host === a.host;
      if (!row || row.expires_at <= now || !matches) return Response.json(null);
      return Response.json({ host: row.host, login: row.login, github_id: row.github_id });
    }
    // Connected services (src/connect.js). The state of one start: hashed,
    // single use, taken on the first presentation whatever the outcome.
    if (op === "connect_state_put") {
      this.rows("DELETE FROM connect_states WHERE expires_at <= ?", now);
      const expires_at = now + (Number(a.ttl_ms) || 600_000);
      this.rows("INSERT INTO connect_states (hash, login, github_id, name, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)", a.hash, a.login, a.github_id, a.name, a.verifier, expires_at);
      if ((await this.state.storage.getAlarm()) == null) await this.state.storage.setAlarm(expires_at + 1000);
      return Response.json({ expires_at });
    }
    if (op === "connect_state_take") {
      const [row] = this.rows("DELETE FROM connect_states WHERE hash = ? RETURNING login, github_id, name, verifier, expires_at", String(a.hash ?? ""));
      if (!row || row.expires_at <= now || row.name !== a.name) return Response.json(null);
      return Response.json({ login: row.login, github_id: row.github_id, name: row.name, verifier: row.verifier });
    }
    // The value is a blob this object cannot read (sealed by the Worker under
    // the connect key); the plain columns and the summary are what GET
    // /connect lists. Every write moves the person's version.
    if (op === "connect_put" || op === "connect_delete") {
      const out = op === "connect_put" ? this.connectPut(a, now) : this.connectDelete(a, now);
      // The credential owed to its issuer is the alarm's to finish if this request does not.
      if (out.revocation) await this.armSweep(now);
      return Response.json(out);
    }
    if (op === "connect_refuse") {
      this.rows("INSERT INTO connect_refusals (login, name, at) VALUES (?, ?, ?) ON CONFLICT (login, name) DO UPDATE SET at = excluded.at", a.login, a.name, now);
      return Response.json({ ok: true });
    }
    // The refusals still in force: older ones are forgotten here.
    if (op === "connect_refusals") {
      this.rows("DELETE FROM connect_refusals WHERE at <= ?", now - CONNECT_REFUSAL_MS);
      return Response.json(this.rows("SELECT name, at FROM connect_refusals WHERE login = ? ORDER BY name", a.login));
    }
    if (op === "connect_list") {
      const cols = a.blobs ? "login, name, github_id, kind, blob, expires_at, summary, created_at, updated_at" : "login, name, github_id, kind, expires_at, summary, created_at, updated_at";
      return Response.json(this.rows(`SELECT ${cols} FROM connections WHERE login = ? ORDER BY name`, a.login));
    }
    // The broker's read: the rows and the version they are, in one step.
    if (op === "connect_read") {
      const rows = this.rows("SELECT login, name, github_id, kind, blob, expires_at, summary, generation FROM connections WHERE login = ? ORDER BY name", a.login);
      return Response.json({ version: this.connectVersion(a.login), rows });
    }
    // Held open while the person's version is still `since`, at most
    // CONNECT_WAIT_MAX_MS; answers the version either way.
    if (op === "asked_put") {
      this.rows("INSERT INTO asked (login, at) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET at = excluded.at", String(a.login ?? "").toLowerCase(), now);
      return Response.json({ ok: true });
    }
    if (op === "asked_get") {
      const [row] = this.rows("SELECT at FROM asked WHERE login = ?", String(a.login ?? "").toLowerCase());
      return Response.json({ ago_s: row ? Math.max(0, Math.floor((now - row.at) / 1000)) : null });
    }
    if (op === "connect_wait") {
      const login = String(a.login ?? "");
      const since = Number(a.since);
      const wait = Math.min(CONNECT_WAIT_MAX_MS, Math.max(0, Number(a.wait_ms) || 0));
      if (wait > 0 && this.connectVersion(login) === since) {
        let resolve;
        const woken = new Promise((r) => (resolve = r));
        const set = this.connectWaiters.get(login) ?? new Set();
        set.add(resolve);
        this.connectWaiters.set(login, set);
        let timer;
        await Promise.race([woken, new Promise((r) => (timer = setTimeout(r, wait)))]);
        clearTimeout(timer);
        set.delete(resolve);
        if (!set.size && this.connectWaiters.get(login) === set) this.connectWaiters.delete(login);
      }
      return Response.json({ version: this.connectVersion(login) });
    }
    // A per-key sliding-window limit: counts this hit unless the key already
    // made `limit` of them within `window_ms`; then {ok: false, retry_after_s}.
    if (op === "rate_hit") {
      const key = String(a.key ?? "").slice(0, 200);
      const limit = Math.max(1, Number(a.limit) || 1);
      const window = Math.max(1000, Number(a.window_ms) || 60_000);
      this.rows("DELETE FROM rate_hits WHERE key = ? AND at <= ?", key, now - window);
      const [{ n, oldest }] = this.rows("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM rate_hits WHERE key = ?", key);
      if (n >= limit) return Response.json({ ok: false, retry_after_s: Math.max(1, Math.ceil((oldest + window - now) / 1000)) });
      const [hit] = this.rows("INSERT INTO rate_hits (key, at, until) VALUES (?, ?, ?) RETURNING rowid AS id", key, now, now + window);
      await this.armSweep(now);
      return Response.json({ ok: true, id: hit.id });
    }
    // A hit given back: the action it counted did not happen.
    if (op === "rate_release") {
      this.rows("DELETE FROM rate_hits WHERE key = ? AND rowid = ?", String(a.key ?? "").slice(0, 200), Number(a.id));
      return Response.json({ ok: true });
    }
    if (typeof op === "string" && op.startsWith("idem_")) {
      const out = await this.idempotencyOp({ ...a, op }, now);
      if (op === "idem_begin" && out.action === "run") await this.armSweep(now);
      return Response.json(out);
    }
    if (typeof op === "string" && op.startsWith("revoke_")) {
      const out = this.revokeOp({ ...a, op }, now);
      if (op === "revoke_add" || op === "revoke_failed") await this.armSweep(now);
      return Response.json(out);
    }
    const push = await pushStoreOp(this, op, a, now);
    if (push) return push;
    const front = await frontendStoreOp(this, op, a, now);
    if (front) return front;
    const peers = await peerStoreOp(this, op, a, now);
    if (peers) {
      if (op === "peer_jti") await this.armSweep(now);
      return peers;
    }
    return new Response("unknown op", { status: 400 });
  }

  // Sweeps what expired, drains the revoke outbox, and sets the alarm for whatever is left.
  async alarm() {
    const now = Date.now();
    this.rows("DELETE FROM pod_tickets WHERE expires_at <= ?", now);
    this.rows("DELETE FROM connect_states WHERE expires_at <= ?", now);
    this.rows("DELETE FROM tokens WHERE expires_at <= ?", now);
    this.rows("DELETE FROM frontend_tickets WHERE expires_at <= ?", now);
    this.rows("DELETE FROM frontend_sessions WHERE expires_at <= ?", now);
    this.rows("DELETE FROM rate_hits WHERE until <= ?", now);
    this.rows("DELETE FROM idempotency WHERE expires_at <= ?", now);
    peerSweep(this, now);
    this.sweepWebSignIn(now);
    await this.drainRevocations(now);
    await this.armSweep(Date.now(), { replace: true });
  }
}

// The Worker side: the `/auth/*` routes and request authentication.
const authStub = (env) => env.AUTH.get(env.AUTH.idFromName("auth"));
export async function authCall(env, body) {
  const r = await authStub(env).fetch("https://auth/", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`auth store: ${r.status}`);
  return r.json();
}

// A bearer token is read from the `authorization` header and nowhere else: a URL lands in logs,
// history and referrers, so no long-lived token ever travels in one. A WebSocket client that cannot
// set headers asks for a ticket first (`POST /auth/ws-ticket`) and puts that in the query.
function bearer(request) {
  const h = request.headers.get("authorization") ?? "";
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return null;
}

/** The workspace a socket upgrade opens (`/w/<workspace>/ws`), or null for any other path. */
const WS_UPGRADE_PATH = /^\/w\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/ws\/?$/;
const WS_TICKET_PREFIX = "ws:";
const isUpgrade = (request) => (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";

/**
 * The principal a socket ticket stands for, or null. The ticket is single use (taken whatever the
 * outcome), lives 60 seconds and is bound to ONE workspace and the agent that asked, so a ticket
 * that reaches a log opens one socket once, in the workspace it was minted for.
 */
async function wsTicketPrincipal(env, settings, request, url) {
  if (!isUpgrade(request)) return null;
  const ticket = url.searchParams.get("ticket") ?? "";
  const m = WS_UPGRADE_PATH.exec(url.pathname);
  if (!m || !POD_TICKET_SHAPE.test(ticket)) return null;
  const row = await authCall(env, { op: "ticket_take", ticket, host_prefix: `${WS_TICKET_PREFIX}${m[1]}:` });
  if (!row) return null;
  const agent = row.host.slice(`${WS_TICKET_PREFIX}${m[1]}:`.length);
  if (gated(settings)) {
    const r = await authStub(env).fetch("https://auth/", { method: "POST", body: JSON.stringify({ op: "person", github_id: row.github_id }) });
    const person = r.ok ? await r.json() : null;
    if (!person) return null;
    const a = await accessStillOk(env, settings, person);
    if (!a.ok) throw new AuthError(403, "no_repo_access", a.detail);
  }
  return { login: row.login, github_id: row.github_id, agent, token_id: null };
}

// Every gate this server has, asked of GitHub for one login: {ok, unanswered?, detail}. The user
// list is configuration (no question to ask); the organisations are asked with the GitHub App; push
// access to the gate repositories likewise. A gate that cannot be asked at all (an organisation
// without the App installed on it) is not a gate that can be asked again: the answer given at
// sign-in stands for it. A definite no from any gate wins over a gate that did not answer.
// Several organisations admit a person who is in any one of them: a no stands only when every one
// answered no (an organisation that could not be asked may be the one that admitted them).
async function recheckGates(env, gh, login) {
  if (gh.users.length && !gh.users.includes(login.toLowerCase())) return { ok: false, detail: `${login} is not in this server's user list` };
  let unanswered = null;
  if (gh.orgs.length) {
    const app = githubApp(env);
    if (app) {
      let member = false;
      let askedAll = true;
      let pending = null;
      for (const org of gh.orgs) {
        const m = await app.orgMember(org, login);
        if (m.unanswered) pending = m.detail;
        if (m.unanswered || m.skipped) askedAll = false;
        if (m.member) {
          member = true;
          break;
        }
      }
      if (!member && pending !== null) unanswered = pending;
      else if (!member && askedAll) {
        const which = gh.orgs.length === 1 ? `the ${gh.orgs[0]} organization` : `any of the ${gh.orgs.join(", ")} organizations`;
        return { ok: false, detail: `${login} is no longer an active member of ${which}` };
      }
    }
  }
  if (gh.repos.length) {
    const a = await repoAccess(env, gh, login);
    if (!a.ok && !a.unanswered) return { ok: false, detail: a.detail ?? `${login} no longer has push access to ${gh.repos.join(" or ")}` };
    if (a.unanswered) unanswered = a.detail;
  }
  return unanswered === null ? { ok: true, detail: null } : { ok: false, unanswered: true, detail: unanswered };
}

// Is there a gate whose answer changes while a token lives (the user list is read at every request)?
const askable = (env, gh) => gh.repos.length > 0 || (gh.orgs.length > 0 && !!githubApp(env));
const gated = (gh) => gh.repos.length > 0 || gh.orgs.length > 0 || gh.users.length > 0;

// One recheck per person at a time: requests that arrive while GitHub is being asked share its
// answer (this isolate; across isolates the checked-at guard of the write decides).
const rechecking = new Map();
// A person's first question about a team that GitHub could not answer: when it may be asked again.
const teamFirstAsk = new Map();
const TEAM_FIRST_ASK_WAIT_MS = 5_000;

// The admission machine (src/admission.machine.js) applied to ONE subject whose answer is a row with
// the `people` admission columns: a person under every gate, or a person under one team. The stored
// answer stands for GATEWAY_ACCESS_RECHECK_S; past that, `subject.ask` asks GitHub again and
// `subject.write` records the answer. When GitHub cannot be asked the last answer stands, asked again
// only after a backoff, and not past GATEWAY_ACCESS_UNKNOWN_MS (24 h): then the subject is refused,
// until GitHub answers. `subject` is { key, label, confirm, ask(), write(event, detail, expectCheckedAt) }.
async function settleAccess(gh, who, now, subject) {
  const { label } = subject;
  const { state, ctx } = admissionState(who, now, { recheckMs: gh.recheckMs, ceilingMs: gh.unknownMs });
  const decided = step(admission, state, "request", ctx);
  if (!decided.ok) return { ok: false, detail: `${label} cannot be admitted (${decided.reason})` };
  const refusal = (detail) => ({ ok: false, detail: detail ?? who.access_detail ?? `${label} no longer has access` });
  if (decided.effects.includes("record") && !decided.effects.includes("recheck")) {
    // Unanswered for longer than the ceiling: recorded as a refusal, so every credential agrees.
    await subject.write("expire", undefined, who.access_checked_at ?? null);
    return refusal(`GitHub could not be asked for more than ${Math.round(gh.unknownMs / 3_600_000)} h to confirm ${subject.confirm}`);
  }
  if (!decided.effects.includes("recheck")) return decided.effects.includes("deny") ? refusal() : { ok: true, detail: null };

  let flight = rechecking.get(subject.key);
  if (!flight) {
    flight = (async () => {
      const g = await subject.ask();
      const event = g.unanswered ? "recheck_unanswered" : g.ok ? "recheck_ok" : "recheck_refused";
      const w = await subject.write(event, g.detail, who.access_checked_at ?? null);
      // The write found the row already moved: what is there now is the answer.
      const after = w.row ?? null;
      const open = w.ok ? w.state !== "refused" : after ? after.access_ok !== 0 : !g.unanswered && g.ok;
      return { ok: open, detail: open ? null : (g.detail ?? after?.access_detail ?? null) };
    })().finally(() => rechecking.delete(subject.key));
    rechecking.set(subject.key, flight);
  }
  const r = await flight;
  return r.ok ? { ok: true, detail: null } : refusal(r.detail);
}

// Does this person still pass every gate? `who` is a `people` row (or a token row joined with one).
export async function accessStillOk(env, gh, who, now = Date.now()) {
  if (!gated(gh)) return { ok: true, detail: null };
  const login = String(who.login ?? "");
  if (gh.users.length && !gh.users.includes(login.toLowerCase())) return { ok: false, detail: `${login} is not in this server's user list` };
  if (!askable(env, gh)) {
    // The gates cannot be asked again, so the answer given at the last sign-in stands: for a person whose last
    // sign-in was as a guest it is "refused", and only signing in as a member changes it.
    return who.person_guest ? { ok: false, detail: `${login} was refused by this server's gates at their last sign-in and is a guest of a board, not a member` } : { ok: true, detail: null };
  }
  return settleAccess(gh, who, now, {
    key: who.github_id,
    label: login,
    confirm: login,
    ask: () => recheckGates(env, gh, login),
    write: (event, detail, expect) => authCall(env, { op: "access", github_id: who.github_id, event, detail, expect_checked_at: expect }),
  });
}

// A person's membership of one thing GitHub or a peer answers for (a team, or a peer's team), as {ok} or
// {ok: false, detail}, and `unanswered: true` when nothing is known: it could not be asked and no earlier answer
// stands (a first question). The same machine as `accessStillOk`, one row per person and thing: the answer stands
// for the recheck period, an unanswered recheck keeps it until the ceiling, then it fails closed.
// `m` names the thing: `key` (the in-flight and wait key), `label`, `confirm`, `row` (read the stored row),
// `put` (write the first answer), `write` (move the row by an event) and `ask` (ask the one that knows).
async function membershipStillOk(gh, m, now) {
  const row = await m.row();
  if (!row) {
    // Never asked: there is no last answer to stand in for one, so the one that knows being down is a refusal that
    // is not a "no". It is not asked again on every request while it is down (a short wait, in this isolate).
    const waiting = teamFirstAsk.get(m.key);
    if (waiting && waiting.until > now) return { ok: false, unanswered: true, detail: waiting.detail };
    let flight = rechecking.get(m.key);
    if (!flight) {
      flight = (async () => {
        const g = await m.ask();
        if (g.unanswered) {
          for (const [k, v] of teamFirstAsk) if (v.until <= Date.now()) teamFirstAsk.delete(k);
          teamFirstAsk.set(m.key, { until: Date.now() + TEAM_FIRST_ASK_WAIT_MS, detail: g.detail });
        } else {
          teamFirstAsk.delete(m.key);
          await m.put(g);
        }
        return g;
      })().finally(() => rechecking.delete(m.key));
      rechecking.set(m.key, flight);
    }
    const g = await flight;
    return g.ok ? { ok: true, detail: null } : { ok: false, unanswered: g.unanswered, detail: g.detail };
  }
  const r = await settleAccess(gh, row, now, { key: m.key, label: m.label, confirm: m.confirm, ask: m.ask, write: m.write });
  return r.ok ? r : { ok: false, detail: r.detail ?? m.noDetail };
}

// Is `login` in this GitHub team ({org, slug, key: "org/slug"}) right now? One row per person and team.
export async function teamStillOk(env, gh, login, team, now = Date.now()) {
  const who = String(login).toLowerCase();
  const app = githubApp(env);
  return membershipStillOk(
    gh,
    {
      key: `team:${who}:${team.key}`,
      label: who,
      confirm: `${who} is in the ${team.key} team`,
      noDetail: `${who} is not in the ${team.key} team`,
      row: () => authCall(env, { op: "team_get", login: who, team: team.key }),
      put: (g) => authCall(env, { op: "team_put", login: who, team: team.key, ok: g.ok, detail: g.detail }),
      write: (event, detail, expect) => authCall(env, { op: "team_access", login: who, team: team.key, event, detail, expect_checked_at: expect }),
      ask: async () => {
        if (!app) return { ok: false, unanswered: true, detail: `cannot read the ${team.key} team: this server has no GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)` };
        const m = await app.teamMember(team.org, team.slug, who);
        return { ok: m.member, unanswered: !!m.unanswered, detail: m.detail };
      },
    },
    now,
  );
}

// Is `login` in the team `team` (`org/slug`, as the PEER knows it) right now, on the peer's word? The peer is asked
// (`ask`: `{ ok, unanswered, detail }`, src/peers.js) and its answer is kept per (peer, team, login) and moved by the
// same machine, so a person who leaves the team loses what it gave within the recheck period, and a peer that cannot
// be asked is believed for the last answer until the ceiling.
export async function peerStillOk(env, gh, peer, team, login, ask, now = Date.now()) {
  const who = String(login).toLowerCase();
  const at = { peer, team, login: who };
  return membershipStillOk(
    gh,
    {
      key: `peer:${peer}:${team}:${who}`,
      label: who,
      confirm: `${who} is in the ${team} team of ${peer}`,
      noDetail: `${who} is not in the ${team} team of ${peer}`,
      row: () => authCall(env, { op: "peer_get", ...at }),
      put: (g) => authCall(env, { op: "peer_put", ...at, ok: g.ok, detail: g.detail }),
      write: (event, detail, expect) => authCall(env, { op: "peer_access", ...at, event, detail, expect_checked_at: expect }),
      ask,
    },
    now,
  );
}

/** Sign-in mode with no usable gate admits nobody (see `githubSettings`). */
function assertGateUsable(gh) {
  if (gh.mode === "github" && gh.gateProblem) throw new AuthError(503, "misconfigured", gh.gateProblem);
}

// The principal behind a request, or null. Open mode has no principals.
// Throws AuthError(403, "no_repo_access") for a person the repository gate refuses.
export async function authenticate(env, request, url) {
  const t = bearer(request);
  const settings = githubSettings(env);
  if (!t) {
    if (!isUpgrade(request) || !url.searchParams.has("ticket")) return null;
    assertGateUsable(settings);
    return wsTicketPrincipal(env, settings, request, url);
  }
  assertGateUsable(settings);
  const row = await authCall(env, { op: "verify", token: t });
  if (!row) return null;
  // A guest's token is the gates' to ask NOTHING: every gate refused the person, and the setting that names
  // them is what admits them, read now. It opens the declared routes (src/board-guests.js) and no other, so a
  // route that calls `authenticate` is closed to a guest unless its group is declared open to one.
  if (row.guest) {
    const g = await guestAccessFor(env, row.login, request.method, url.pathname);
    if (!g.ok) throw new AuthError(403, g.code, g.detail);
    return { login: row.login, github_id: row.github_id, agent: row.agent, token_id: row.id, guest: true, ...(g.via ? { via: g.via } : {}) };
  }
  const a = await accessStillOk(env, settings, row);
  if (!a.ok) throw new AuthError(403, "no_repo_access", a.detail);
  return { login: row.login, github_id: row.github_id, agent: row.agent, token_id: row.id };
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, code, detail) => json({ error: detail, code, detail }, status);
// A failure nobody planned for: the caller gets a stable code and no text (an exception's message
// can name a table, a path or a peer); the detail goes to the server's log.
function internalError(where, e) {
  console.error(JSON.stringify({ auth: "internal", where, error: String(e?.message ?? e).slice(0, 500) }));
  return fail(500, "internal", "internal error");
}
// The pod gate answers a BROWSER (or Traefik on its behalf): plain text, never cached.
const plain = (status, body, headers = {}) =>
  new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });

// The forwardAuth target. Traefik sends the original request's headers and
// X-Forwarded-{Host,Uri,Proto}; the answer is 200 (plus X-Forwarded-User,
// which Traefik copies onto the request) or a 302 to the app's sign-in.
async function podVerify(env, gh, request, url) {
  // Open mode has no principals: nothing gates the workspace, nothing gates a pod.
  if (gh.mode !== "github") return plain(200, "ok");
  if (gh.gateProblem) return plain(503, `the admission gate is unusable: ${gh.gateProblem}`);
  const pod = podSettings(env);
  if (!pod.configured) return plain(503, "the pod gate is not configured: this server knows no pod zone (GATEWAY_POD_ZONE) or app origin (GATEWAY_APP_ORIGIN)");
  if (!env.GATEWAY_BROKER_SECRET) return plain(501, "this gateway holds no broker secret, so it cannot sign pod cookies");
  const raw = request.headers.get("x-forwarded-host") || url.host;
  const host = podHost(pod, raw);
  if (!host) return plain(403, `${raw} is not a pod host under ${pod.zone}; the pod gate protects pod hostnames only`);
  const uri = request.headers.get("x-forwarded-uri") || "/";
  const proto = request.headers.get("x-forwarded-proto") === "http" ? "http" : "https";
  const next = `${proto}://${host}${uri.startsWith("/") ? uri : "/"}`;
  // The sign-in this browser begins here: a nonce cookie on THIS host, and its digest in the address the app is
  // sent, so the ticket the app asks for can only be spent by the browser that holds the cookie (podCallback).
  // A cookie already there is kept, so the requests a page makes at once (a favicon, a script) do not each
  // replace the one the person's sign-in is about to be bound to.
  const toApp = async () => {
    const held = cookieValue(request, POD_NONCE_COOKIE);
    const nonce = POD_NONCE_SHAPE.test(held) ? held : hex(crypto.getRandomValues(new Uint8Array(16)));
    return plain(302, `sign in at ${pod.appOrigin} to open ${host}`, {
      location: `${pod.appOrigin}/auth/pod?next=${encodeURIComponent(next)}&bind=${await podBind(nonce)}`,
      "set-cookie": podNonceCookie(nonce, POD_NONCE_MAX_AGE_S),
    });
  };
  const who = await readPodCookie(env, cookieValue(request, POD_COOKIE), host);
  if (!who) return toApp();
  if (gated(gh)) {
    const r = await authStub(env).fetch("https://auth/", { method: "POST", body: JSON.stringify({ op: "person", github_id: who.github_id }) });
    const person = r.ok ? await r.json() : null;
    if (!person || !(await accessStillOk(env, gh, person)).ok) return toApp();
  }
  return plain(200, who.login, { "x-forwarded-user": who.login });
}

// Reached ON THE POD HOST as `/.cn/auth/callback?ticket&next` (Traefik routes
// that prefix here without the middleware): the ticket becomes the host's cookie.
async function podCallback(env, request, url) {
  const pod = podSettings(env);
  if (!pod.configured) return plain(503, "the pod gate is not configured on this server");
  if (!env.GATEWAY_BROKER_SECRET) return plain(501, "this gateway holds no broker secret, so it cannot sign pod cookies");
  const raw = request.headers.get("x-forwarded-host") || url.host;
  const host = podHost(pod, raw);
  if (!host) return plain(403, `${raw} is not a pod host under ${pod.zone}`);
  const ticket = url.searchParams.get("ticket") ?? "";
  if (!POD_TICKET_SHAPE.test(ticket)) return plain(400, "ticket is required");
  // Only the browser that began this sign-in on this host holds the nonce the ticket was bound to. Without
  // it the link is someone else's (a ticket an attacker minted for their own account, sent to a victim),
  // and the ticket is left alone: it is not spent by a browser that cannot use it.
  const nonce = cookieValue(request, POD_NONCE_COOKIE);
  if (!POD_NONCE_SHAPE.test(nonce)) return plain(403, `this sign-in did not begin in this browser; open ${host} again`);
  const row = await authCall(env, { op: "ticket_take", ticket, host: podTicketKey(host, await podBind(nonce)) });
  if (!row) return plain(403, `this sign-in link is used up, expired, or not for ${host}; open the page again`);
  const now = Date.now();
  const cookie = await mintPodCookie(env, { host, login: row.login, github_id: row.github_id, exp: now + POD_COOKIE_MAX_AGE_S * 1000 });
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", location: safePodPath(url.searchParams.get("next")) });
  headers.append("set-cookie", podCookieHeader(cookie, POD_COOKIE_MAX_AGE_S));
  // The nonce is spent with the ticket.
  headers.append("set-cookie", podNonceCookie("", 0));
  return new Response(`signed in to ${host} as ${row.login}\n`, { status: 302, headers });
}

function podLogout(env, request, url) {
  const pod = podSettings(env);
  const host = podHost(pod, request.headers.get("x-forwarded-host") || url.host) ?? url.host;
  return plain(200, `signed out of ${host}`, { "set-cookie": podCookieHeader("", 0) });
}

async function readJson(request) {
  try {
    return (await request.json()) ?? {};
  } catch {
    return {};
  }
}

// A form POST to github.com (the device flow's two endpoints), answered as JSON.
async function githubForm(gh, p, form) {
  let res;
  try {
    res = await fetch(`${gh.url}${p}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "gateway" },
      body: new URLSearchParams(form).toString(),
    });
  } catch (e) {
    throw new AuthError(502, "github_unreachable", `could not reach GitHub: ${e.message}`);
  }
  if (!res.ok) throw new AuthError(502, "github_error", `GitHub answered ${res.status} to ${p}`);
  return res.json();
}

// A GitHub token in, a gateway token out: the identity, the gates, the mint.
async function mintForGithubToken(env, gh, githubToken, label, mint = (m) => authCall(env, { op: "mint", ...m })) {
  assertGateUsable(gh);
  const { who, a, guest } = await admit(env, gh, githubToken);
  return mint({
    login: who.login,
    github_id: who.github_id,
    agent: agentIdFor(who.login, label),
    ttl_days: gh.ttlDays,
    access_checked: gated(gh),
    access_detail: a.detail,
    ...(guest ? { guest: true } : {}),
  });
}

// The gate at Better Auth's boundary (src/web-auth.js): the GitHub token Better Auth holds
// is asked who it belongs to (the user list and the organisation) and then the repository
// gate, exactly as for a token the CLI hands over. Anything short of a clear yes refuses.
function webAdmit(env, gh) {
  return async ({ provider, githubUserId, accessToken }) => {
    if (provider !== WEB_PROVIDER) throw refusal("only GitHub signs in here");
    if (!accessToken) throw refusal("no GitHub token to check");
    if (gh.gateProblem) throw refusal(gh.gateProblem);
    // The same decision as a token's exchange: a member, or a guest of a board, or a refusal.
    let admitted;
    try {
      admitted = await admit(env, gh, accessToken);
    } catch (e) {
      if (e instanceof AuthError) throw refusal(e.unanswered ? `GitHub could not be asked: ${e.message}` : e.message, (e.refusedBy ?? e.who)?.login);
      throw e;
    }
    if (githubUserId !== null && githubUserId !== admitted.who.github_id) throw refusal("the GitHub token is another person's", admitted.who.login);
  };
}

// The OAuth scope sign-in asks GitHub for. Identity (`GET /user`) needs none,
// and the repository gate asks the GitHub App, not the person: only the
// optional organisation gate reads the person's membership, which needs
// `read:org`. Asking for it otherwise would put an organisation approval
// prompt in front of everyone for a check this server never makes.
const signInScope = (gh) => (gh.orgs.length ? "read:org" : "");

// ---- limits on the endpoints nobody has signed in to --------------------------------
//
// Each of these makes this server call GitHub (or writes a row for Better Auth) for whoever asks.
// A limit per client address stops one source from using them to burn GitHub's rate limit or to fill
// the object's storage; a second, global limit per endpoint bounds the whole even when the address
// is not trustworthy. The count lives in the Auth object (`rate_hit`), so it is shared by every
// isolate and survives a restart of the Worker.
//
// The address is `cf-connecting-ip` (set by Cloudflare in front of the tunnel) or, without it, the
// LAST `x-forwarded-for` entry (the one the nearest proxy added; the ones before it are the
// client's own to write). The app's backend calls the sign-in start from its own address for every
// visitor, so it states the visitor's in two headers of its own (`EDGE_IP_HEADER` and `EDGE_MAC_HEADER`):
// the address, and a MAC over it and the minute under a secret only the app and this server hold
// (GATEWAY_EDGE_SECRET). The address is the visitor's only when the MAC verifies; a header without one, or
// with a wrong or stale one, is ignored and the address is what it was before. Without the secret on this
// side nothing is read from them, and a notice says so once. The web flow's limits are generous (a bound, not
// a fairness rule) for as long as the app does not state the visitor.
const OPEN_LIMITS = {
  "POST /auth/token": { name: "token", ip: 20, all: 600 },
  "POST /auth/device": { name: "device", ip: 20, all: 600 },
  "POST /auth/device/token": { name: "device-token", ip: 120, all: 1200 },
  "POST /auth/sign-in/social": { name: "web-start", ip: 120, all: 1200 },
  "GET /auth/callback/github": { name: "web-callback", ip: 120, all: 1200 },
};
const OPEN_LIMIT_WINDOW_MS = 60_000;
/** The headers the app's backend states the visitor's address in (written by apps/client/pages/_worker.js, which holds its own copy of the names). */
const EDGE_IP_HEADER = "x-gateway-client-ip";
const EDGE_MAC_HEADER = "x-gateway-client-mac";
const EDGE_SECRET_MIN_LENGTH = 16;
const EDGE_MAC_SHAPE = /^(\d{1,12})\.([0-9a-f]{64})$/;
const EDGE_SKEW_MINUTES = 1;
const addressShape = (v) => (/^[0-9a-fA-F:.]{2,45}$/.test(v) ? v.toLowerCase() : "");
let edgeNoticeShown = false;

/** The secret the app's backend and this server share, or "" (unset, or too short to be one). */
function edgeSecret(env) {
  const v = typeof env.GATEWAY_EDGE_SECRET === "string" ? env.GATEWAY_EDGE_SECRET.trim() : "";
  return v.length >= EDGE_SECRET_MIN_LENGTH ? v : "";
}

/** The visitor's address the app's backend vouches for in this request, or "" (no secret, no header, a bad or stale MAC). */
async function edgeAddress(env, request, now = Date.now()) {
  const secret = edgeSecret(env);
  const address = addressShape((request.headers.get(EDGE_IP_HEADER) ?? "").trim());
  if (!secret || !address) return "";
  const m = EDGE_MAC_SHAPE.exec((request.headers.get(EDGE_MAC_HEADER) ?? "").trim());
  if (!m) return "";
  const minute = Number(m[1]);
  if (Math.abs(minute - Math.floor(now / 60_000)) > EDGE_SKEW_MINUTES) return "";
  return sameHex(m[2], await hmacHex(secret, `edge-v1\n${address}\n${minute}`)) ? address : "";
}

/** The client's address as the proxy in front of this server states it (or the app's backend vouches for), or "unknown". */
async function clientAddress(env, request) {
  const vouched = await edgeAddress(env, request);
  if (vouched) return vouched;
  const cf = addressShape((request.headers.get("cf-connecting-ip") ?? "").trim());
  if (cf) return cf;
  const xff = (request.headers.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return addressShape(xff.at(-1) ?? "") || "unknown";
}

// A 429 when this address (or the endpoint as a whole) is over its limit, else null.
async function openLimited(env, request, key) {
  const limit = OPEN_LIMITS[key];
  if (!limit) return null;
  // GATEWAY_OPEN_RATE_SCALE multiplies every limit (default 1): for a deployment whose people all
  // share one address, and for the test suites, which sign in far more often than any person does.
  const scale = Math.min(1000, Math.max(1, Math.floor(Number(env.GATEWAY_OPEN_RATE_SCALE)) || 1));
  if (!edgeNoticeShown && (limit.name === "web-start" || limit.name === "web-callback") && !edgeSecret(env)) {
    edgeNoticeShown = true;
    console.warn(JSON.stringify({ auth: "edge_secret_unset", detail: "GATEWAY_EDGE_SECRET is not set (or shorter than 16 characters): the web sign-in limits count the app's own address, not the visitor's" }));
  }
  const address = await clientAddress(env, request);
  for (const [scope, max] of [[`ip:${address}`, limit.ip * scale], ["all", limit.all * scale]]) {
    const r = await authCall(env, { op: "rate_hit", key: `open:${limit.name}:${scope}`, limit: max, window_ms: OPEN_LIMIT_WINDOW_MS });
    if (!r.ok) {
      const res = fail(429, "rate_limited", `too many requests; try again in ${r.retry_after_s} s`);
      res.headers.set("retry-after", String(r.retry_after_s));
      return res;
    }
  }
  return null;
}

// Handles /auth/*. Returns a Response, or null when the path is not an auth route.
export async function authRoutes(env, request, url) {
  const gh = githubSettings(env);
  // The pod-host paths (`/.cn/auth/<x>`, what Traefik sends from a pod
  // hostname) are the same routes as `/auth/pod/<x>`.
  const path = url.pathname.replace(/^\/\.cn\/auth(?=\/|$)/, "/auth/pod").replace(/\/+$/, "");
  const m = request.method;
  if (path === "/auth/verify" && m === "GET") return podVerify(env, gh, request, url);
  if (path === "/auth/config" && m === "GET") {
    // What a client needs before it signs in is public: the mode and the GitHub app's client id. Which
    // organisation and repositories admit a person, how long a token lives and the workspace a client opens
    // are for a signed-in caller, so a stranger learns nothing of the gate from this route. Open mode has no
    // gate and no sign-in, so it answers everything.
    const config = {
      mode: gh.mode,
      github: gh.mode === "github" ? { client_id: gh.clientId || null, url: gh.url, scope: signInScope(gh), device_flow: !!gh.clientId && deviceFlowOn(env), web_flow: webFlowSettings(env, gh, podSettings(env)).enabled } : null,
    };
    let signedIn = gh.mode !== "github";
    if (!signedIn && bearer(request, url)) {
      try {
        signedIn = !!(await authenticate(env, request, url));
      } catch {
        // A token that does not open (revoked, expired, no longer admitted) is a stranger's here.
      }
    }
    if (signedIn) {
      Object.assign(config, {
        org: gh.org || null,
        repos: gh.repos,
        token_ttl_days: gh.ttlDays,
        // The workspace a client opens when it has no other (the host's coordination workspace), so no
        // client spells one.
        workspace: env.GATEWAY_DEFAULT_WORKSPACE || null,
      });
    }
    const res = json(config);
    res.headers.set("cache-control", "no-store");
    return res;
  }
  if (!path.startsWith("/auth/") && path !== "/auth") return null;
  if (gh.mode !== "github") return fail(404, "auth_disabled", "this server runs without sign-in (open mode)");
  try {
    const limited = await openLimited(env, request, `${m} ${path}`);
    if (limited) return limited;
    if (path === "/auth/token" && m === "POST") {
      const body = await readJson(request);
      if (body.agent !== undefined && !AGENT_LABEL_RE.test(String(body.agent))) {
        return fail(400, "bad_agent", "agent is a label of letters, digits, _ and -, at most 64");
      }
      await requireOwnClientToken(gh, body.github_token);
      return json(await mintForGithubToken(env, gh, body.github_token, body.agent), 201);
    }
    // GitHub's device flow, run by the server for a client that cannot call
    // GitHub itself (a browser: GitHub's device endpoints answer no CORS).
    // The GitHub token it yields is exchanged at once and never returned.
    if (path === "/auth/device" && m === "POST") {
      if (!gh.clientId || !deviceFlowOn(env)) return fail(501, "device_flow_off", "this server has no device sign-in (no GitHub OAuth client id, or GATEWAY_DEVICE_FLOW is off)");
      const code = await githubForm(gh, "/login/device/code", { client_id: gh.clientId, ...(signInScope(gh) ? { scope: signInScope(gh) } : {}) });
      if (!code.device_code) throw new AuthError(502, "github_error", `GitHub refused the device code request: ${code.error_description || code.error || "no device_code"}`);
      return json({
        device_code: code.device_code,
        user_code: code.user_code,
        verification_uri: code.verification_uri,
        interval: Number(code.interval) || 5,
        expires_in: Number(code.expires_in) || 900,
      });
    }
    if (path === "/auth/device/token" && m === "POST") {
      if (!gh.clientId || !deviceFlowOn(env)) return fail(501, "device_flow_off", "this server has no device sign-in (no GitHub OAuth client id, or GATEWAY_DEVICE_FLOW is off)");
      const body = await readJson(request);
      if (typeof body.device_code !== "string" || !body.device_code) return fail(400, "bad_request", "device_code is required");
      if (body.agent !== undefined && !AGENT_LABEL_RE.test(String(body.agent))) {
        return fail(400, "bad_agent", "agent is a label of letters, digits, _ and -, at most 64");
      }
      const t = await githubForm(gh, "/login/oauth/access_token", {
        client_id: gh.clientId,
        device_code: body.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      if (t.access_token) return json(await mintForGithubToken(env, gh, t.access_token, body.agent), 201);
      if (t.error === "authorization_pending" || t.error === "slow_down") {
        return json({ pending: true, interval: Number(t.interval) || undefined }, 202);
      }
      if (t.error === "expired_token") return fail(410, "expired", "the code expired; start again");
      if (t.error === "access_denied") return fail(403, "denied", "the sign-in was cancelled on GitHub");
      return fail(400, "device_flow_failed", t.error_description || t.error || "GitHub did not complete the sign-in");
    }
    // The web (redirect) flow is Better Auth's, run inside the Auth object (src/web-auth.js):
    // the app's backend starts it, forwards GitHub's callback and exchanges the session
    // it ends with for a token at `POST /auth/session`. Only those three are reachable.
    if (`${m} ${url.pathname}` === "POST /auth/session" || WEB_FORWARDED.has(`${m} ${url.pathname}`)) {
      return authStub(env).fetch(request);
    }
    if (path === "/auth/pod/callback" && m === "GET") return podCallback(env, request, url);
    if (path === "/auth/pod/logout" && m === "GET") return podLogout(env, request, url);
    const p = await authenticate(env, request, url);
    if (!p) return fail(401, "unauthorized", "sign in with `hq login`");
    if (path === "/auth/whoami" && m === "GET") return json(p.guest ? await guestWhoami(env, p) : p);
    // The pod gate's ticket, for the signed-in app: single-use, 60 s, bound
    // to this host and this person. The person's own token only: an agent's
    // token opens no pod.
    if (path === "/auth/pod-ticket" && m === "POST") {
      if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token can open a pod");
      const pod = podSettings(env);
      if (!pod.configured) return fail(503, "pod_gate_off", "this server knows no pod zone (GATEWAY_POD_ZONE) or app origin (GATEWAY_APP_ORIGIN)");
      const body = await readJson(request);
      const host = podHost(pod, body.host);
      if (!host) return fail(400, "bad_host", `host must be a pod hostname under ${pod.zone} (not the gateway's or the app's own)`);
      // The digest of the nonce cookie the pod host holds for this sign-in (what the gate's redirect to the app
      // carried as `bind`): the ticket opens only in the browser that holds the cookie it names.
      const bind = String(body.bind ?? "");
      if (!POD_BIND_SHAPE.test(bind)) return fail(400, "bind_required", "bind is the digest the pod gate put in the sign-in address (`bind=`)");
      const t = await authCall(env, { op: "ticket", host: podTicketKey(host, bind), login: p.login, github_id: p.github_id, ttl_ms: POD_TICKET_TTL_MS });
      return json({ ticket: t.ticket, host, expires_at: t.expires_at }, 201);
    }
    // A socket's ticket: single-use, 60 s, bound to one workspace and to the agent of the token that
    // asked. A WebSocket upgrade carries it in the query instead of the token.
    if (path === "/auth/ws-ticket" && m === "POST") {
      const body = await readJson(request);
      const workspace = String(body.workspace ?? "");
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspace)) return fail(400, "bad_workspace", "workspace is the name of a workspace");
      const t = await authCall(env, { op: "ticket", host: `${WS_TICKET_PREFIX}${workspace}:${p.agent}`, login: p.login, github_id: p.github_id, ttl_ms: POD_TICKET_TTL_MS });
      return json({ ticket: t.ticket, workspace, expires_at: t.expires_at }, 201);
    }
    if (path === "/auth/logout" && m === "POST") {
      await authCall(env, { op: "revoke", login: p.login, id: p.token_id });
      return json({ ok: true });
    }
    if (path === "/auth/agent-token" && m === "POST") {
      if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token can mint agent tokens");
      const body = await readJson(request);
      if (!AGENT_LABEL_RE.test(String(body.agent ?? ""))) {
        return fail(400, "bad_agent", "agent is a label of letters, digits, _ and -, at most 64");
      }
      const days = Math.min(gh.ttlDays, Math.max(1, Number(body.ttl_days) || gh.ttlDays));
      const row = await authCall(env, { op: "mint", login: p.login, github_id: p.github_id, agent: agentIdFor(p.login, body.agent), ttl_days: days, ...(p.guest ? { guest: true } : {}) });
      return json(row, 201);
    }
    // The person's own tokens are the person's to list and end: an agent's token (a pod's, an
    // agent run's) is a lesser credential and must not read or revoke its owner's.
    if (path === "/auth/tokens" && m === "GET") {
      if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token lists tokens");
      return json(await authCall(env, { op: "list", login: p.login }));
    }
    // The kill switch: every token of the person's agents, ended at once. A person's call only (an agent
    // that could end its siblings could end the one that is watching it), and one audit line, never a token.
    if (path === "/auth/tokens" && m === "DELETE") {
      if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token ends every agent token");
      const r = await authCall(env, { op: "revoke_agents", login: p.login });
      console.log(JSON.stringify({ auth: "tokens.revoke_all", login: p.login, revoked: r.revoked, by: p.token_id }));
      return json({ ok: true, revoked: r.revoked });
    }
    const rm = path.match(/^\/auth\/tokens\/(t[0-9a-f]{12})$/);
    if (rm && m === "DELETE") {
      if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token revokes tokens (an agent ends its own with logout)");
      const r = await authCall(env, { op: "revoke", login: p.login, id: rm[1] });
      return r.revoked ? json({ ok: true }) : fail(404, "not_found", "no such token of yours");
    }
    return fail(404, "not_found", "not found");
  } catch (e) {
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    return internalError(path, e);
  }
}
