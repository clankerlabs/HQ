// The tools server this host runs (`tools:` of the host spec): one integration server for the whole team,
// whose only way in is THIS gateway's sign-in. Two jobs:
//
//   1. SIGN PEOPLE IN THERE. The gateway is a small OpenID Connect provider with exactly one client, the
//      tools server: authorization code, PKCE S256, one use, 60 seconds. Whoever this gateway admits is
//      let in there without an invitation or a password.
//
//        GET  /sign-in/.well-known/openid-configuration   public: the discovery document
//        GET  /sign-in/jwks                               public: the key ID tokens are signed with
//        POST /sign-in/authorize {the query}              the app's call for the signed-in person: {location}
//        POST /sign-in/token                              the tools server's, with its secret: {id_token}
//
//      The browser's address is the app's (`<app origin>/auth/tools`): the person's session is there. What people
//      do most there needs no page of it at all: src/tools-person.js.
//
//   2. SEE THEM OUT. A session or a key there outlives a sign-in here, so everyone who went in is asked
//      about again every hour (the same gate as every request here), and one who lost their access is
//      removed from the organization there, which ends all of it. The same look makes the managers of this
//      gateway (GATEWAY_DEFAULT_MANAGERS) admins there: they add the team's shared accounts.
//
// WHO SOMEONE IS THERE is `<GitHub account number>-<seat>`. The number and never the login, because a
// login can be renamed and taken by another person. The seat goes up when a person is removed: a person
// let in again is a new member, with none of what they held before.
//
// NOTHING OF A CODE IS STORED but the ticket (the pod gate's table, src/auth.js). What the ID token must
// repeat travels in the code itself, and the ticket is bound to its digest, so a changed one opens nothing.
//
// THE SIGNING KEY is an Ed25519 key derived from GATEWAY_BROKER_SECRET, like this server's other keys: the
// same after a restart and on every node, and a new one when that secret is rotated.
//
// Settings: GATEWAY_TOOLS_ORIGIN (its public address), GATEWAY_TOOLS_ADDRESS (where it answers on the
// containers' network, the `TOOLS` binding), GATEWAY_TOOLS_SECRET (shared with it). Without them: off.

import { AuthError, accessStillOk, authCall, authenticate, githubSettings, podSettings, sha256 } from "./auth.js";
import { parseManagers } from "./util.js";
import { toolsAdminEmail, toolsAdminPassword, toolsCall } from "../lib/tools-admin.mjs";

const CODE_TTL_MS = 60_000;
const ID_TOKEN_SECONDS = 300;
/** The most a value of the authorization request may hold: it travels in the code. */
const MAX_VALUE = 512;

const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uText = (text) => b64u(enc.encode(text));
const unb64uText = (text) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

/** What the pair needs, or null when this host runs no tools server. */
export function toolsSettings(env) {
  const origin = String(env.GATEWAY_TOOLS_ORIGIN ?? "").replace(/\/+$/, "");
  const publicOrigin = String(env.GATEWAY_PUBLIC_ORIGIN ?? "").replace(/\/+$/, "");
  const { appOrigin } = podSettings(env);
  if (!origin || !publicOrigin || !appOrigin || !env.GATEWAY_TOOLS_SECRET || !env.GATEWAY_BROKER_SECRET || !env.TOOLS) return null;
  return {
    origin,
    publicOrigin,
    issuer: `${publicOrigin}/sign-in`,
    authorize: `${appOrigin}/auth/tools`,
    clientId: new URL(origin).host,
    callback: `${origin}/api/auth/callback/sso`,
    // Where a service sends the browser after a sign-in to it (the server's own setting names it: host/tools.ts).
    toolsCallback: `${publicOrigin}/tools/callback`,
    secret: env.GATEWAY_TOOLS_SECRET,
  };
}

/** Is `url` the tools server that runs beside this gateway? */
export const isHosted = (env, url) => toolsSettings(env)?.origin === new URL(url).origin;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const fail = (status, code, detail) => json({ error: detail, code, detail }, status);

// ---- the key --------------------------------------------------------------------------

// An Ed25519 private key in PKCS#8 is this prefix and the 32-byte seed (RFC 8410).
const PKCS8_ED25519 = Uint8Array.of(0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20);

let signing = null; // { secret, keys }
function signingKey(env) {
  if (signing?.secret === env.GATEWAY_BROKER_SECRET) return signing.keys;
  const keys = (async () => {
    const mac = await crypto.subtle.importKey("raw", enc.encode(env.GATEWAY_BROKER_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const seed = new Uint8Array(await crypto.subtle.sign("HMAC", mac, enc.encode("factory-sign-in")));
    const pkcs8 = new Uint8Array(PKCS8_ED25519.length + seed.length);
    pkcs8.set(PKCS8_ED25519);
    pkcs8.set(seed, PKCS8_ED25519.length);
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
    const { x } = await crypto.subtle.exportKey("jwk", privateKey);
    // The key's id is its RFC 7638 thumbprint, so a new key is a new id.
    const kid = b64u(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify({ crv: "Ed25519", kty: "OKP", x }))));
    return { privateKey, jwk: { kty: "OKP", crv: "Ed25519", x, kid, use: "sig", alg: "EdDSA" } };
  })();
  signing = { secret: env.GATEWAY_BROKER_SECRET, keys };
  return keys;
}

async function idToken(env, claims) {
  const { privateKey, jwk } = await signingKey(env);
  const head = `${b64uText(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: jwk.kid }))}.${b64uText(JSON.stringify(claims))}`;
  return `${head}.${b64u(await crypto.subtle.sign("Ed25519", privateKey, enc.encode(head)))}`;
}

// ---- the routes -----------------------------------------------------------------------

/** Handles /sign-in/*. A Response, or null when the path is not one. */
export async function toolsRoutes(env, request, url) {
  if (!url.pathname.startsWith("/sign-in/")) return null;
  const s = toolsSettings(env);
  if (!s) return fail(404, "not_found", "this host runs no tools server");
  const route = `${request.method} ${url.pathname.slice("/sign-in".length)}`;
  if (route === "GET /.well-known/openid-configuration") {
    return json(
      {
        issuer: s.issuer,
        authorization_endpoint: s.authorize,
        token_endpoint: `${s.issuer}/token`,
        jwks_uri: `${s.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["EdDSA"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        scopes_supported: ["openid", "email", "profile"],
      },
      200,
      { "cache-control": "public, max-age=300" },
    );
  }
  if (route === "GET /jwks") return json({ keys: [(await signingKey(env)).jwk] }, 200, { "cache-control": "public, max-age=300" });
  if (route === "POST /authorize") return authorize(env, s, request, url);
  if (route === "POST /token") return token(env, s, request);
  return fail(404, "not_found", "not found");
}

const codeKey = async (details) => `sign-in:${await sha256(details)}`;

// The app asks for the signed-in person.
async function authorize(env, s, request, url) {
  try {
    const p = await authenticate(env, request, url);
    if (!p) return fail(401, "unauthorized", "sign in first");
    const q = (await request.json().catch(() => null)) ?? {};
    return json({ location: await signInCode(env, s, p, (k) => q[k]) });
  } catch (e) {
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    throw e;
  }
}

/**
 * Where a sign-in request of the tools server's goes back to, with a code for the person `p`. `read(name)` is a value of
 * the request. Refused with an AuthError. Only a person's own token signs in: an agent's signs nobody in.
 */
export async function signInCode(env, s, p, read) {
  if (p.agent !== p.login) throw new AuthError(403, "person_only", "only a person's own token signs in to the tools server");
  const value = (k) => {
    const v = read(k);
    return typeof v === "string" && v.length <= MAX_VALUE ? v : "";
  };
  // A request that does not come from the one client is answered here, never sent on to an address it names.
  if (value("client_id") !== s.clientId || value("redirect_uri") !== s.callback) throw new AuthError(400, "bad_client", "this sign-in was not started by the tools server");
  if (value("response_type") !== "code" || value("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(value("code_challenge"))) throw new AuthError(400, "bad_request", "the sign-in request is not a code request with PKCE S256");
  const details = b64uText(JSON.stringify({ challenge: value("code_challenge"), nonce: value("nonce") }));
  const t = await authCall(env, { op: "ticket", host: await codeKey(details), login: p.login, github_id: p.github_id, ttl_ms: CODE_TTL_MS });
  const to = new URL(s.callback);
  to.searchParams.set("code", `${t.ticket}.${details}`);
  to.searchParams.set("state", value("state"));
  to.searchParams.set("iss", s.issuer);
  return to.toString();
}

// The client's id and secret, from the header or the form (RFC 6749 section 2.3.1).
function clientOf(request, form) {
  const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!basic) return { id: form.get("client_id"), secret: form.get("client_secret") };
  try {
    const [id, ...rest] = atob(basic[1]).split(":");
    return { id: decodeURIComponent(id), secret: decodeURIComponent(rest.join(":")) };
  } catch {
    return {};
  }
}

async function token(env, s, request) {
  const form = new URLSearchParams(await request.text());
  const client = clientOf(request, form);
  // Digests are compared, so the time this takes says nothing about the secret.
  const known = client.id === s.clientId && (await sha256(String(client.secret ?? ""))) === (await sha256(s.secret));
  if (!known) return json({ error: "invalid_client" }, 401);
  if (form.get("grant_type") !== "authorization_code") return json({ error: "unsupported_grant_type" }, 400);
  const [ticket, details = ""] = String(form.get("code") ?? "").split(".");
  const row = await authCall(env, { op: "ticket_take", ticket, host: await codeKey(details) });
  if (!row) return json({ error: "invalid_grant" }, 400);
  const { challenge, nonce } = JSON.parse(unb64uText(details));
  const proof = b64u(await crypto.subtle.digest("SHA-256", enc.encode(String(form.get("code_verifier") ?? ""))));
  if (proof !== challenge || form.get("redirect_uri") !== s.callback) return json({ error: "invalid_grant" }, 400);
  const { seat } = await authCall(env, { op: "tools_enter", github_id: row.github_id, login: row.login });
  const sub = `${row.github_id}-${seat}`;
  const now = Math.floor(Date.now() / 1000);
  const signed = await idToken(env, {
    iss: s.issuer,
    sub,
    aud: s.clientId,
    iat: now,
    exp: now + ID_TOKEN_SECONDS,
    ...(nonce ? { nonce } : {}),
    // An address this gateway vouches for, on its own host name: a person's real one is never asked for.
    email: memberEmail(s, sub),
    email_verified: true,
    name: row.login,
    preferred_username: row.login,
  });
  // The access token opens nothing here: the protocol asks for one, and this provider has no other API.
  return json({ access_token: b64u(crypto.getRandomValues(new Uint8Array(32))), token_type: "Bearer", expires_in: ID_TOKEN_SECONDS, scope: "openid email profile", id_token: signed });
}

const memberEmail = (s, sub) => `${sub}@${new URL(s.publicOrigin).hostname}`;

// ---- seeing people out ------------------------------------------------------------------

/** One row per person who went in: their seat, whether they are in now, and when to ask about them again. */
export const TOOLS_SCHEMA = `
CREATE TABLE IF NOT EXISTS tools_people (
  github_id INTEGER PRIMARY KEY,
  login     TEXT NOT NULL,
  seat      INTEGER NOT NULL,
  -- 1 from the sign-in there until the removal there was confirmed.
  inside    INTEGER NOT NULL,
  check_at  INTEGER NOT NULL
);
`;
const checkEvery = (env) => Number(env.GATEWAY_TOOLS_CHECK_MS) || 60 * 60_000;
/** How long a person is given to arrive there with their ID token. */
const SETTLE_MS = 15_000;
/** The logins that manage this gateway, and so the tools server beside it. */
export const managersOf = (env) => parseManagers(env.GATEWAY_DEFAULT_MANAGERS).logins;
const isManager = (env, login) => managersOf(env).includes(login);
/** After a removal the tools server did not take. */
const retryAfter = (env) => Math.min(5 * 60_000, checkEvery(env));

/** The Auth object's op: the person goes in now. Answers their seat. */
export function toolsEnter(env, rows, a, now) {
  const [row] = rows(
    `INSERT INTO tools_people (github_id, login, seat, inside, check_at) VALUES (?, ?, 1, 1, ?)
     ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, inside = 1, check_at = excluded.check_at
     RETURNING seat`,
    a.github_id,
    a.login,
    // A manager is looked at once they are in there, everyone else at the usual time.
    now + (isManager(env, a.login) ? Math.min(SETTLE_MS, checkEvery(env)) : checkEvery(env)),
  );
  return row;
}

/** This gateway started, and who manages it may have changed: a manager who is in there already is looked at now, not at the usual time. */
export function toolsStarted(env, rows) {
  for (const login of managersOf(env)) rows("UPDATE tools_people SET check_at = 0 WHERE inside = 1 AND login = ?", login);
}

/** When the Auth object's alarm must next look (null: nobody is in). */
export const toolsNextCheck = (rows) => rows("SELECT MIN(check_at) AS at FROM tools_people WHERE inside = 1")[0]?.at ?? null;

/** The Auth object's alarm: everyone due is asked about again, and whoever lost their access is removed there. */
export async function toolsCheck(env, rows, now) {
  const s = toolsSettings(env);
  const due = rows("SELECT github_id, login, seat FROM tools_people WHERE inside = 1 AND check_at <= ? ORDER BY check_at LIMIT 50", now);
  // One sign-in there serves the whole round, and only a round with something to do there makes it.
  let admin = null;
  const there = () => (admin ??= adminSession(env, s));
  for (const who of due) {
    let next = now + checkEvery(env);
    try {
      const person = await authCall(env, { op: "person", github_id: who.github_id });
      const access = await accessStillOk(env, githubSettings(env), person);
      if (!access.ok) {
        next = now + retryAfter(env);
        if (s) {
          await removeMember(await there(), memberEmail(s, `${who.github_id}-${who.seat}`));
          rows("UPDATE tools_people SET inside = 0, seat = seat + 1 WHERE github_id = ? AND seat = ?", who.github_id, who.seat);
          console.log(JSON.stringify({ tools: "removed", login: who.login, detail: access.detail }));
          continue;
        }
      } else if (s && isManager(env, who.login)) await promoteManager(await there(), memberEmail(s, `${who.github_id}-${who.seat}`));
    } catch (e) {
      next = now + retryAfter(env);
      console.error(JSON.stringify({ tools: "check_failed", login: who.login, error: String(e?.message ?? e).slice(0, 200) }));
    }
    rows("UPDATE tools_people SET check_at = ? WHERE github_id = ?", next, who.github_id);
  }
  await admin?.then((a) => a.end()).catch(() => null);
}

/** Signed in there as its administrator: the organization, a call in it, and the end of the session. */
async function adminSession(env, s) {
  const send = (...a) => env.TOOLS.fetch(...a);
  const call = (path, body, cookie) => toolsCall(send, s.origin, s.origin, path, { body, cookie });
  const signedIn = await call("/api/auth/sign-in/email", { email: toolsAdminEmail(s.publicOrigin), password: await toolsAdminPassword(s.secret) });
  if (!signedIn.ok) throw new Error(`the tools server refused its administrator (${signedIn.status})`);
  const { cookie } = signedIn;
  const orgs = await call("/api/auth/organization/list", undefined, cookie);
  const organizationId = orgs.data?.[0]?.id;
  if (!organizationId) throw new Error("the tools server has no organization");
  return {
    organizationId,
    call: (action, body) => call(`/api/auth/organization/${action}`, body, cookie),
    end: () => call("/api/auth/sign-out", {}, cookie),
  };
}

/** They are not a member there afterwards, or this throws. */
async function removeMember({ call, organizationId }, email) {
  const gone = await call("remove-member", { memberIdOrEmail: email, organizationId });
  if (!gone.ok && gone.data?.code !== "MEMBER_NOT_FOUND") throw new Error(`the tools server did not remove the member (${gone.status})`);
}

/** A manager is an admin there afterwards. Nobody is ever made less than they are: that is the admins' to say. */
async function promoteManager({ call, organizationId }, email) {
  const q = new URLSearchParams({ organizationId, filterField: "role", filterValue: "member", filterOperator: "eq", limit: "1000" });
  const { data } = await call(`list-members?${q}`);
  const member = data?.members?.find((m) => m.user?.email === email);
  if (!member) return;
  const made = await call("update-member-role", { memberId: member.id, role: "admin", organizationId });
  if (!made.ok) throw new Error(`the tools server did not make the member an admin (${made.status})`);
}
