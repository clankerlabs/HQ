// Connected services: a person links an HTTP MCP server's own account to their
// pod with a click, and the pod's provision reads the credential through the
// broker -- no human copies a key, no host owner seeds one per developer, and
// nobody registers anything at the service.
//
// gateway is the OAUTH CLIENT here (authorization code + PKCE, a PUBLIC client:
// no client secret), one per server the fleet declares. The servers come from
// GATEWAY_CONNECT_SERVERS, a JSON array the engine renders from the repositories'
// `agents.http[].connect` blocks and the fleet file's `integrations[]`:
//
//   [{ name, label, url, scopes: [...], mintUrl | null, revokeUrl | null }]
//
// `url` is the server's MCP endpoint; nothing about OAuth is configured.
//
// THE CLIENT ID IS A URL this server serves (OAuth Client ID Metadata
// Documents, draft-ietf-oauth-client-id-metadata-document -- the MCP
// authorization spec's preferred client identification):
//
//   GET  /connect/:name/client.json  PUBLIC (the authorization server fetches
//        it): {client_id: <this URL>, client_name, client_uri, redirect_uris:
//        [<origin>/connect/<name>/callback], grant_types, response_types,
//        token_endpoint_auth_method: "none", scope}. So there is nothing to
//        register and nothing to store, and every host -- each with its own
//        GATEWAY_PUBLIC_ORIGIN -- is its own client with zero setup.
//
// An issuer that takes no such document and offers a `registration_endpoint`
// is asked for a client id instead (RFC 7591, the MCP spec's other way). The
// issuer's metadata alone decides which one is used. ONE CLIENT PER
// CONNECTION: every start registers its own, the id is sealed with the state
// row and then with the tokens it got, and nothing else remembers it.
//
// THE ENDPOINTS ARE DISCOVERED from `url`, in the order the MCP authorization
// spec defines (this is the spec's list, not a legacy fallback):
//   0. one unauthenticated request to `url`: a 401 whose `WWW-Authenticate`
//      header names a `resource_metadata` URL (https, on the MCP url's own
//      host) is where RFC 9728 metadata is read first;
//   1. RFC 9728 protected-resource metadata: that URL, else the path-inserted
//      `<origin>/.well-known/oauth-protected-resource<path>`, then
//      `<origin>/.well-known/oauth-protected-resource`; the document's
//      `resource` must name the MCP url (the root document may name its
//      origin), or it is not used (RFC 9728 section 3.3); its
//      `authorization_servers[0]` is the issuer;
//   2. RFC 8414 / OIDC metadata of that issuer: `/.well-known/oauth-
//      authorization-server<issuer path>`, `/.well-known/openid-configuration
//      <issuer path>`, `<issuer path>/.well-known/openid-configuration`.
// The issuer must say `client_id_metadata_document_supported: true` or name a
// `registration_endpoint`, and list `S256` among `code_challenge_methods_supported`, or the answer is
// `unsupported`. Each fetch follows no redirect, has a timeout and a byte cap
// and takes JSON only; a 4xx moves to the next document of the list, anything
// else is `discovery`. A success is cached per server for an hour in the
// isolate.
//
// THE RESOURCE: the authorization request and every token request (the code
// exchange and a refresh) carry `resource`, the identifier the server's own
// metadata gives itself (RFC 8707), so the token is issued for that server.
//
// THE ISSUER OF A RESPONSE: the issuer's identifier is sealed with the state
// row at start. The authorization response's `iss` (RFC 9207) is compared with
// it exactly before the code is used, and is required when the issuer's
// metadata says `authorization_response_iss_parameter_supported`.
//
// WHERE THIS SERVER MAY GO: every discovered endpoint (authorization, token,
// revocation) must be on the MCP url's host or on the issuer's host, and
// every URL is https -- loopback http only when the MCP url is itself on
// loopback (a test double). The network itself is the second fence: workerd's
// outbound service (lib/serve.mjs) reaches PUBLIC addresses only, and private
// ones only when a CONFIGURED URL (`url`, `mintUrl`, `revokeUrl`) is on
// loopback -- so a discovered document can name another public host of the
// issuer's, never widen what this server's network reaches.
//
// The flow, for the signed-in app (through its backend-for-frontend, the
// session token as the bearer):
//
//   POST /connect/:name/start        -> {url}: the authorize URL (discovered),
//        client_id = the document's URL. A STATE ROW {login, name, the PKCE
//        verifier (sealed)} is kept in the Auth object, 10 minutes, single
//        use; the browser is sent to `url`. The body carries nothing: what
//        the connection covers is chosen at the service (unknown fields are
//        ignored). When it is the tools server this host runs that would ask,
//        the person's tap is the consent (src/tools-session.js): the connection
//        is made at once and `url` is where the callback below would end.
//        A discovery failure is {code: "discovery" | "unsupported"},
//        which the app words.
//   GET  /connect/:name/callback?code&state   a top-level navigation back to
//        THIS origin (the redirect URI the client document lists). A browser
//        here proves nothing about who started the connection (the authorize
//        URL can be sent to someone else), so this hop takes nothing and
//        302s to `<app origin>/connect/<name>/callback?code&state&iss`, where the
//        app has the person's session, and the app finishes it with
//   POST /connect/:name/callback {code, state, error?, iss?}  (the person's bearer)
//        -> {location}: the state row is taken (single use; spent whether or
//        not it is the caller's) and must name the caller -- any other person
//        gets `connect_error=state` and nothing is exchanged or stored; then
//        the code is exchanged at the discovered `token_endpoint`
//        with the verifier and the URL client id, and then
//          - with `mintUrl`: it is POSTed with the OAuth bearer and the `key`
//            of its JSON answer is what is stored (a DURABLE key the server
//            mints for this person; the OAuth token is used once and dropped).
//            The rest of that answer is a NON-secret SUMMARY kept beside the
//            sealed key, each part checked and dropped when it is not one:
//              account:    {id, label}          whose account at the service
//              workspaces: [{id, label}, ...]   what the key covers there,
//                                               chosen at the service (at
//                                               most MAX_WORKSPACES)
//              manageUrl:  where to change that set: https (loopback http
//                          only for a loopback MCP url), no credentials, on
//                          the same site as the MCP url's host or the
//                          issuer's;
//          - without: {access_token, refresh_token?, expires_at?} is stored,
//            and the broker refreshes it when it is about to expire.
//        `location` is `<app origin>/you/connectors?connected=<name>`, or on any
//        failure `?connect_error=<short code>` -- never the server's own text.
//        A service that answers 403 with the error envelope code
//        ACCESS_REQUIRED or ORG_MEMBERSHIP_REQUIRED (at the token endpoint or
//        at `mintUrl`) is not a technical failure: the team has no access
//        there yet. That is `?connect_error=access&service=<display name>&host=<host>`
//        (the service's own display name from the dev-container file and the host
//        of its url, where access is requested, so the app words it without
//        knowing any), audited `refused:access`,
//        and the person's stored connection to that service (one that was
//        working until access was withdrawn) is cleared, so Settings says Not
//        connected and the next pod read carries no key.
//   POST /connect                    the person and their agents are connected to the tools server this host runs, where
//        they are not yet, and the same answer as GET. Nobody is asked: HQ is that server's only sign-in, so the app does
//        this when it is opened. What the person's agents may use there is their own choice (src/tools-manage.js), kept there,
//        and this never widens it. 502 `connectors_unavailable`: it could not be done, and nothing else changed
//   GET  /connect                    {servers: [{name, label, service, host, purpose, connected,
//                                       login?, since?, account?, workspaces?, manageUrl?}]}
//        `service` is the display name of the service behind the row (serviceLabel:
//        both rows of one service carry the same one, so the app shows ONE card)
//        and `host` the hostname of the server's own url (serviceHost: where to
//        request access; display only, absent when the url has none)
//        and `purpose` is `agents` (the key the pod's agents use) or `app` (the
//        person's own connection to an integration); the two stay separate approvals here.
//        A row that is not connected carries `access: "refused"` for 24 hours
//        after the service said the team has no access (the time is kept in
//        the connection store, `connect_refusals`; a new connection or the day
//        passing clears it): the app shows the service unavailable.
//        ONE connection per (person, server): connecting again replaces it.
//   DELETE /connect/:name            a minted key revokes ITSELF: with
//        `revokeUrl`, `DELETE revokeUrl` with the key as the bearer (a durable
//        key is not an OAuth token, so RFC 7009 would revoke nothing); an OAuth
//        row goes to the discovered `revocation_endpoint` when there is one.
//        The row is deleted whatever the issuer answered. 204.
//
// INTEGRATIONS (an entry with `api`, from the fleet file's `integrations[]`): a
// connection the GATEWAY uses for the person, at that address, and no pod
// receives, with its own name, scopes and client document and no mint: the
// person's OAuth token is stored (and refreshed) like any OAuth row, but
// `connectionsFor` -- the broker's read -- skips it, and the one reader is
// `integrationConnection` (src/integrations.js).
//
// `mintUrl` and `revokeUrl` stay explicit: they are the product's contract
// with the server, not OAuth plumbing.
//
// AT REST every value is AES-GCM ciphertext under a key HKDF-derived from
// GATEWAY_CONNECT_KEY (32 bytes, hex; a credential file like the broker key),
// a random IV per row and the (login, name) pair as associated data -- so a
// copied data volume holds nothing readable and a row moved to another person
// does not decrypt. Without the key every /connect route answers 503.
//
// The broker side (`GET /broker/connections[?since=<version>&wait=<s>]`,
// src/broker.js) hands a pod the SUBJECT's own rows, decrypted, and nothing
// else's, with the person's connections VERSION: a counter the Auth object
// moves on every connect, disconnect and refresh that changes a stored value,
// so a pod holding `version` can wait for the next change. One audit line per
// outcome: {"connect": <name>, "login", "outcome"} -- never a value.

import { AuthError, LOGIN_RE, authenticate, outbox, podSettings } from "./auth.js";
import { ToolsFailure, consentHere } from "./tools-session.js";
import { isHosted } from "./tools.js";

const CONNECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONNECT_STATE_TTL_MS = 10 * 60 * 1000;
/** An OAuth token the broker hands out is refreshed when it expires within this window. */
const REFRESH_WITHIN_MS = 5 * 60 * 1000;
const HKDF_INFO = "gateway-connect-v1";
const MAX_VALUE_BYTES = 16 * 1024;
/** The most workspaces a connection's summary lists; an answer naming more keeps none. */
export const MAX_WORKSPACES = 100;
const MAX_ID = 128;
const MAX_LABEL = 120;
const MAX_MANAGE_URL = 2048;

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const randomBytes = (n) => {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
};
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** The service's error envelope ({error: {code, message}}): its code only, uppercase letters and underscores, or null. */
export function upstreamCode(body) {
  const c = body?.error?.code;
  return typeof c === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(c) ? c : null;
}

/** The codes a service answers 403 with when the person's team has been given no access to it (or no longer has it). */
const ACCESS_CODES = Object.freeze(["ACCESS_REQUIRED", "ORG_MEMBERSHIP_REQUIRED"]);

/**
 * Is this answer the service saying "your team has no access here"? A 403
 * whose error envelope code is one of ACCESS_CODES. Any other 403 (a missing
 * scope, a workspace the key does not cover) is not, and is never read as one.
 */
export function isAccessRefusal(status, body) {
  return status === 403 && ACCESS_CODES.includes(upstreamCode(body));
}

class ConnectFailure extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.code = code;
  }
}

// ---- the servers ------------------------------------------------------------------

const httpsUrl = (v) => {
  if (typeof v !== "string" || !v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) return null;
    if (u.username || u.password || u.hash) return null;
    return u.toString();
  } catch {
    return null;
  }
};
const isLoopback = (h) => h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);

/**
 * What people call the service behind a server: the label of the integration
 * on the same host when there is one, else the server's own label.
 * Only ever shown, never matched.
 */
export function serviceLabel(server, servers) {
  const named = servers.find((x) => x.api && new URL(x.url).host === new URL(server.url).host);
  return (named ?? server).label;
}

/**
 * Where people go for the service: the hostname of the server's own url, without
 * a leading `www.` (plain data from the dev-container file, so no name of any
 * service is written in this code), or null when the url has none. The app says
 * "Request it from <host>"; only ever shown, never matched.
 */
export function serviceHost(server) {
  try {
    const h = new URL(String(server?.url ?? "")).hostname.replace(/^www\./, "");
    return h || null;
  } catch {
    return null;
  }
}

/** The servers a person may connect: GATEWAY_CONNECT_SERVERS parsed and checked; an entry that is not one is dropped. */
/** @public Read by name from tests/gateway-settings.test.ts (a `node -e` import, which knip cannot see). */
export function connectServers(env) {
  const raw = String(env.GATEWAY_CONNECT_SERVERS ?? "").trim();
  if (!raw) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const name = String(s.name ?? "");
    const url = httpsUrl(s.url);
    const mintUrl = s.mintUrl ? httpsUrl(s.mintUrl) : null;
    const revokeUrl = s.revokeUrl ? httpsUrl(s.revokeUrl) : null;
    if (!CONNECT_NAME_RE.test(name) || seen.has(name) || !url || (s.mintUrl && !mintUrl) || (s.revokeUrl && !revokeUrl)) continue;
    // An integration holds the person's OAuth token, never a minted key, and its API is on the host the token is for.
    const api = s.api ? httpsUrl(s.api)?.replace(/\/+$/, "") : null;
    if (s.api && (!api || new URL(api).search || new URL(url).search || new URL(api).origin !== new URL(url).origin || mintUrl || revokeUrl)) continue;
    const scopes = (Array.isArray(s.scopes) ? s.scopes : []).filter((x) => typeof x === "string" && /^[\x21-\x7e]{1,128}$/.test(x) && !x.includes('"') && !x.includes("\\"));
    seen.add(name);
    out.push({ name, label: typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 80) : name, url, scopes, mintUrl, revokeUrl, ...(api ? { api } : {}), ...(api && s.manage === true ? { manage: true } : {}) });
  }
  return out;
}

// ---- the client document (OAuth Client ID Metadata Documents) ------------------------

const originOf = (publicOrigin) => String(publicOrigin ?? "").trim().replace(/\/+$/, "");
const callbackUrl = (publicOrigin, name) => `${originOf(publicOrigin)}/connect/${name}/callback`;
/** The client id: the URL of the document below, on this server's own public origin. */
const clientIdUrl = (publicOrigin, name) => `${originOf(publicOrigin)}/connect/${name}/client.json`;

/** The client metadata document an authorization server fetches at the client id. */
function clientDocument(server, publicOrigin) {
  const origin = originOf(publicOrigin);
  return {
    client_id: clientIdUrl(origin, server.name),
    client_name: `${server.label} on ${new URL(origin).host}`,
    client_uri: origin,
    redirect_uris: [callbackUrl(origin, server.name)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    // No scopes declared, no `scope` member: an empty string would ask for nothing by name.
    ...(server.scopes.length ? { scope: server.scopes.join(" ") } : {}),
  };
}

// ---- discovery (RFC 9728, then RFC 8414 / OIDC, in the MCP spec's order) ---------------

/** A discovery result is reused this long in the isolate. */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 5000;
const DISCOVERY_MAX_BYTES = 64 * 1024;
/** How long a call to the issuer (a token, a refresh, a revoke) may take before it counts as unreachable. */
const ISSUER_TIMEOUT_MS = 10_000;
const discoveryCache = new Map(); // server name -> { url, at, value }

/** A URL discovery may hand out: https, or loopback http only when the MCP url is itself on loopback; no credentials, no fragment. */
function discoveredUrl(v, mcpUrl) {
  const at = httpsUrl(v);
  if (!at) return null;
  const u = new URL(at);
  if (isLoopback(u.hostname) && !isLoopback(new URL(mcpUrl).hostname)) return null;
  return at;
}

/** `<origin>/.well-known/<suffix><path>`: the RFC 8414 / 9728 path insertion (a trailing slash dropped, a root path inserts nothing). */
function wellKnown(base, suffix) {
  const u = new URL(base);
  const p = u.pathname.replace(/\/+$/, "");
  return `${u.origin}/.well-known/${suffix}${p}`;
}

// One discovery fetch: the JSON object, `"next"` (a 4xx: try the next document
// of the list), or a ConnectFailure("discovery"). No redirect is followed.
async function fetchDocument(url) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, { headers: { accept: "application/json", "user-agent": "gateway" }, redirect: "manual", signal: ac.signal });
    } catch (e) {
      throw new ConnectFailure("discovery", `could not reach ${new URL(url).host}: ${e.message}`);
    }
    if (res.status >= 400 && res.status < 500) {
      res.body?.cancel?.();
      return "next";
    }
    if (res.status !== 200) {
      res.body?.cancel?.();
      throw new ConnectFailure("discovery", `${url} answered ${res.status}`);
    }
    if (!/^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i.test(res.headers.get("content-type") ?? "")) {
      res.body?.cancel?.();
      throw new ConnectFailure("discovery", `${url} is not JSON`);
    }
    if (Number(res.headers.get("content-length") ?? 0) > DISCOVERY_MAX_BYTES) {
      res.body?.cancel?.();
      throw new ConnectFailure("discovery", `${url} is too large`);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DISCOVERY_MAX_BYTES) {
        reader.cancel().catch(() => {});
        throw new ConnectFailure("discovery", `${url} is too large`);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.byteLength;
    }
    let doc;
    try {
      doc = JSON.parse(dec.decode(bytes));
    } catch {
      throw new ConnectFailure("discovery", `${url} is not JSON`);
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ConnectFailure("discovery", `${url} is not a JSON object`);
    return doc;
  } finally {
    clearTimeout(timer);
  }
}

/** The first document of a list that answers, or a ConnectFailure("discovery") when none does. */
async function firstDocument(urls) {
  for (const u of urls) {
    const doc = await fetchDocument(u);
    if (doc !== "next") return { url: u, doc };
  }
  throw new ConnectFailure("discovery", `none of ${urls.join(", ")} answered`);
}

const sameIssuer = (a, b) => String(a ?? "").replace(/\/+$/, "") === String(b ?? "").replace(/\/+$/, "");

/**
 * The `resource_metadata` URL of the Bearer challenge in a `WWW-Authenticate` header value, or null.
 * A header is a list of challenges, each a scheme and its `name=value` parameters (a value is a token
 * or a quoted string); only the Bearer challenge's parameter counts.
 */
export function resourceMetadataOf(header) {
  if (typeof header !== "string") return null;
  const re = /[\s,]*([^\s,="]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*)))?/y;
  let scheme = null;
  let m;
  while (re.lastIndex < header.length && (m = re.exec(header))) {
    const [, word, quoted, bare] = m;
    if (quoted === undefined && bare === undefined) scheme = word.toLowerCase();
    else if (scheme === "bearer" && word.toLowerCase() === "resource_metadata") return (quoted ?? bare).replace(/\\(.)/g, "$1");
    if (m[0] === "") break;
  }
  return null;
}

/**
 * The metadata URL the server's own 401 names, when it does and it may be used: one unauthenticated
 * request to the MCP url (no redirect, a timeout, the body never read), an https URL (loopback http for a
 * loopback MCP url) on the MCP url's own host. Any other answer, or none, is null: the well-known
 * documents are asked instead.
 */
async function challengedMetadataUrl(server) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": "gateway" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "gateway", version: "0" } } }),
      redirect: "manual",
      signal: ac.signal,
    });
    res.body?.cancel?.();
    if (res.status !== 401) return null;
    const named = resourceMetadataOf(res.headers.get("www-authenticate"));
    const at = named && discoveredUrl(named, server.url);
    return at && new URL(at).host === new URL(server.url).host ? at : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The server's OAuth endpoints, discovered from its MCP url:
 * {issuer, issuerId, issuerParameter, resource, authorizationEndpoint, tokenEndpoint, revocationEndpoint | null,
 * registrationEndpoint | null (null: the client id is the document's URL)}.
 * Throws a ConnectFailure: `discovery` (a document missing, refused,
 * malformed, or naming an endpoint off the two hosts) or `unsupported` (the
 * issuer takes neither a client metadata document nor a registration, or not PKCE S256).
 */
export async function discover(server, { now = Date.now() } = {}) {
  const hit = discoveryCache.get(server.name);
  if (hit && hit.url === server.url && now - hit.at < DISCOVERY_TTL_MS) return hit.value;
  const mcp = new URL(server.url);
  const named = await challengedMetadataUrl(server);
  const root = `${mcp.origin}/.well-known/oauth-protected-resource`;
  const resourceDocs = [...new Set([...(named ? [named] : []), wellKnown(server.url, "oauth-protected-resource"), root])];
  const { url: resourceDocUrl, doc: resource } = await firstDocument(resourceDocs);
  // RFC 9728 section 3.3: the document says which resource it describes, and it is used only when that is
  // the one it was asked for. The root document of a server with a path may name the origin instead.
  const names = (v) => typeof resource.resource === "string" && sameIssuer(resource.resource, v);
  if (!names(server.url) && !(resourceDocUrl === root && names(mcp.origin)))
    throw new ConnectFailure("discovery", `the metadata at ${mcp.host} describes ${typeof resource.resource === "string" ? "another resource" : "no resource"}`);
  if (!Array.isArray(resource.authorization_servers) || resource.authorization_servers.length === 0)
    throw new ConnectFailure("unsupported", `${server.url} names no authorization server`);
  const issuer = discoveredUrl(resource.authorization_servers[0], server.url);
  if (!issuer || new URL(issuer).search) throw new ConnectFailure("discovery", `${server.url}'s authorization server is not an https URL`);
  const iss = new URL(issuer);
  const issuerPath = iss.pathname.replace(/\/+$/, "");
  const asDocs = [wellKnown(issuer, "oauth-authorization-server"), wellKnown(issuer, "openid-configuration")];
  if (issuerPath) asDocs.push(`${iss.origin}${issuerPath}/.well-known/openid-configuration`);
  const { doc: meta } = await firstDocument(asDocs);
  // RFC 8414 §3.3: the document is the issuer's own, or it is not used.
  if (!sameIssuer(meta.issuer, issuer)) throw new ConnectFailure("discovery", `the metadata at ${iss.host} names another issuer`);
  const hosts = new Set([mcp.host, iss.host]);
  const endpoint = (key, required) => {
    const v = meta[key];
    if (v == null && !required) return null;
    const at = discoveredUrl(v, server.url);
    if (!at) throw new ConnectFailure("discovery", `the issuer's ${key} is not an https URL`);
    if (!hosts.has(new URL(at).host)) throw new ConnectFailure("discovery", `the issuer's ${key} is on ${new URL(at).host}, neither the server's host nor the issuer's`);
    return at;
  };
  const authorizationEndpoint = endpoint("authorization_endpoint", true);
  const tokenEndpoint = endpoint("token_endpoint", true);
  const revocationEndpoint = endpoint("revocation_endpoint", false);
  const methods = Array.isArray(meta.code_challenge_methods_supported) ? meta.code_challenge_methods_supported : [];
  if (!methods.includes("S256")) throw new ConnectFailure("unsupported", "the issuer does not take PKCE S256");
  // The issuer reads our document, or it hands out client ids: its metadata says which.
  const registrationEndpoint = meta.client_id_metadata_document_supported === true ? null : endpoint("registration_endpoint", false);
  if (meta.client_id_metadata_document_supported !== true && !registrationEndpoint) throw new ConnectFailure("unsupported", "the issuer takes neither a client metadata document nor a client registration");
  const value = {
    issuer,
    // The identifier the issuer gives itself: what an authorization response's `iss` must equal.
    issuerId: meta.issuer,
    issuerParameter: meta.authorization_response_iss_parameter_supported === true,
    resource: resource.resource,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    registrationEndpoint,
  };
  discoveryCache.set(server.name, { url: server.url, at: now, value });
  return value;
}

// ---- the key and the ciphertext -------------------------------------------------------

/** The AES-GCM key derived from GATEWAY_CONNECT_KEY, or null when the server holds none (or not 32 hex bytes). */
export async function connectKey(env) {
  const raw = String(env.GATEWAY_CONNECT_KEY ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(raw)) return null;
  const ikm = Uint8Array.from(raw.match(/../g), (h) => parseInt(h, 16));
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(HKDF_INFO) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const aad = (login, name) => enc.encode(`${login}\n${name}`);

/** `v1.<b64url iv>.<b64url ciphertext>`: `value` (an object) sealed for one (login, name). */
export async function sealValue(key, login, name, value) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(login, name) }, key, enc.encode(JSON.stringify(value)));
  return `v1.${b64u(iv)}.${b64u(ct)}`;
}

/** The object a blob seals for (login, name), or null (another key, another row, not a blob). */
async function openValue(key, login, name, blob) {
  const m = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(blob ?? ""));
  if (!m) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(m[1]), additionalData: aad(login, name) }, key, unb64u(m[2]));
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}

// ---- the store (the Auth object's ops) ------------------------------------------------------

async function store(env, body) {
  const r = await env.AUTH.get(env.AUTH.idFromName("auth")).fetch("https://auth/", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`auth store: ${r.status}`);
  return r.json();
}

function audit(name, login, outcome) {
  console.log(JSON.stringify({ connect: name, login, outcome }));
}

// ---- the OAuth client ---------------------------------------------------------------

/** PKCE (RFC 7636): a 43-character verifier and its S256 challenge. */
export async function pkcePair() {
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  return { verifier, challenge };
}

/**
 * The client id one connection uses: the document's URL, or the id the issuer gives the client it
 * describes (RFC 7591: a public client, so no secret comes back or is kept).
 */
async function clientIdFor(server, endpoints, publicOrigin) {
  if (!endpoints.registrationEndpoint) return clientIdUrl(publicOrigin, server.name);
  // The issuer names the client itself, so the document's own id is left out.
  const { client_id: _url, ...client } = clientDocument(server, publicOrigin);
  let res;
  try {
    res = await fetch(endpoints.registrationEndpoint, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "gateway" },
      body: JSON.stringify(client),
      redirect: "manual",
      signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ConnectFailure("discovery", `could not reach ${new URL(endpoints.registrationEndpoint).host}: ${e.message}`);
  }
  const body = res.ok ? await res.json().catch(() => null) : null;
  if (!res.ok) res.body?.cancel?.();
  const id = body?.client_id;
  if (typeof id !== "string" || !/^[\x21-\x7e]{1,512}$/.test(id)) throw new ConnectFailure("discovery", `the registration endpoint answered ${res.status} with no client id`);
  return id;
}

/** The authorize URL for one start: response_type=code, the connection's client id, PKCE S256, the server's scopes. */
function authorizeUrlFor(server, endpoints, { publicOrigin, clientId, state, challenge }) {
  const u = new URL(endpoints.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", callbackUrl(publicOrigin, server.name));
  u.searchParams.set("resource", endpoints.resource);
  if (server.scopes.length) u.searchParams.set("scope", server.scopes.join(" "));
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

/** A 3xx: the answer of an endpoint that sends the request somewhere else, which no call here follows. */
const isRedirect = (status) => status >= 300 && status < 400;

// A form POST answered as JSON (the token and revocation endpoints). No redirect is followed: the
// request carries a code, a verifier or a token, and a 3xx would send them on to an address nobody
// listed. A 3xx is a failure (`ok` false, `redirected` true, no body read).
async function formPost(url, form, headers = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "gateway", ...headers },
      body: new URLSearchParams(form).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ConnectFailure("token", `could not reach ${new URL(url).host}: ${e.message}`);
  }
  if (isRedirect(res.status)) {
    res.body?.cancel?.();
    return { status: res.status, ok: false, redirected: true, body: {} };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, redirected: false, body: body && typeof body === "object" ? body : {} };
}

// The code exchange: {client_id, access_token, refresh_token?, expires_at?} or a failure.
async function exchangeCode(server, endpoints, { code, verifier, clientId, publicOrigin }) {
  const r = await formPost(endpoints.tokenEndpoint, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl(publicOrigin, server.name),
    client_id: clientId,
    resource: endpoints.resource,
  });
  if (r.body.error === "invalid_grant") throw new ConnectFailure("bad_code", "the code is used up or expired");
  if (isAccessRefusal(r.status, r.body)) throw new ConnectFailure("access", "the token endpoint says this team has no access");
  if (!r.ok || typeof r.body.access_token !== "string" || !r.body.access_token) throw new ConnectFailure("token", `the token endpoint answered ${r.status}`);
  return tokenRecord(r.body, { client_id: clientId });
}

function tokenRecord(body, previous) {
  const out = { client_id: previous.client_id, access_token: body.access_token };
  const refresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : previous.refresh_token;
  if (refresh) out.refresh_token = refresh;
  const ttl = Number(body.expires_in);
  if (Number.isFinite(ttl) && ttl > 0) out.expires_at = Date.now() + ttl * 1000;
  return out;
}

// The refresh grant, for an OAuth connection the broker is about to hand out.
async function refreshToken(endpoints, record) {
  const r = await formPost(endpoints.tokenEndpoint, { grant_type: "refresh_token", refresh_token: record.refresh_token, client_id: record.client_id, resource: endpoints.resource });
  if (!r.ok || typeof r.body.access_token !== "string" || !r.body.access_token) return null;
  return tokenRecord(r.body, record);
}

// The site a host is on, for the manage link: an IP address or a name of one
// or two labels is its own; a longer name drops its first label (so
// api.example.com and app.example.com are one site). No public-suffix list:
// the comparison is exact on what remains.
function siteOf(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":") || /^\d+(\.\d+){3}$/.test(h)) return h;
  const labels = h.split(".");
  return labels.length >= 3 ? labels.slice(1).join(".") : h;
}

const cleanText = (v, max) => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= max && !/[\u0000-\u001f\u007f]/.test(t) ? t : null;
};
const pairOf = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const id = cleanText(typeof v.id === "number" && Number.isSafeInteger(v.id) ? String(v.id) : v.id, MAX_ID);
  const label = cleanText(v.label, MAX_LABEL);
  return id && label ? { id, label } : null;
};

/**
 * The NON-secret summary of a mint answer, every part checked on its own and
 * dropped when it is not one: {account?, workspaces?, manageUrl?}, or null
 * when nothing is left. `issuer` is the discovered issuer URL (its host may
 * hold the manage page). Never reads `key`.
 */
export function mintSummary(body, server, issuer) {
  if (!body || typeof body !== "object") return null;
  const out = {};
  const account = pairOf(body.account);
  if (account) out.account = account;
  if (Array.isArray(body.workspaces) && body.workspaces.length <= MAX_WORKSPACES) {
    const list = body.workspaces.map(pairOf);
    if (list.every(Boolean)) out.workspaces = list;
  }
  if (typeof body.manageUrl === "string" && body.manageUrl.length <= MAX_MANAGE_URL) {
    const at = discoveredUrl(body.manageUrl, server.url);
    if (at) {
      const host = new URL(at).hostname;
      const anchors = [new URL(server.url).hostname, ...(issuer ? [new URL(issuer).hostname] : [])];
      if (anchors.some((a) => siteOf(a) === siteOf(host))) out.manageUrl = at;
    }
  }
  return Object.keys(out).length ? out : null;
}

/** A stored summary (the Auth object's JSON text) read back, checked again; {} when there is none. */
function storedSummary(text) {
  if (typeof text !== "string" || !text) return {};
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return {};
  }
  if (!v || typeof v !== "object") return {};
  const out = {};
  const account = pairOf(v.account);
  if (account) out.account = account;
  if (Array.isArray(v.workspaces) && v.workspaces.length <= MAX_WORKSPACES && v.workspaces.every(pairOf)) out.workspaces = v.workspaces.map(pairOf);
  if (typeof v.manageUrl === "string" && httpsUrl(v.manageUrl)) out.manageUrl = v.manageUrl;
  return out;
}

// `mintUrl` with the OAuth bearer: the durable key the server mints for this
// person, and the summary of the rest of the answer. The service decides what
// the key covers; nothing here names a workspace.
async function mintKey(server, accessToken, issuer) {
  let res;
  try {
    res = await fetch(server.mintUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "gateway",
      },
      body: "{}",
      // The request carries the OAuth bearer: a redirect is never followed, and is a failure.
      redirect: "manual",
    });
  } catch (e) {
    throw new ConnectFailure("mint", `could not reach ${new URL(server.mintUrl).host}: ${e.message}`);
  }
  if (isRedirect(res.status)) {
    res.body?.cancel?.();
    throw new ConnectFailure("mint", `the mint endpoint answered a redirect (${res.status}), which is not followed`);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const key = body && typeof body === "object" ? body.key : undefined;
  if (isAccessRefusal(res.status, body)) throw new ConnectFailure("access", "the mint endpoint says this team has no access");
  if (!res.ok || typeof key !== "string" || !key || key.length > MAX_VALUE_BYTES) throw new ConnectFailure("mint", `the mint endpoint answered ${res.status} with no key`);
  return { key, summary: mintSummary(body, server, issuer) };
}

// Revocation of ONE credential at its issuer. A minted key is not an OAuth token: it revokes itself
// at `revokeUrl` (DELETE, the key as the bearer), or nowhere. An OAuth row goes to the discovered
// RFC 7009 endpoint, every token it holds. The answer decides what happens to the outbox row:
//   done         the issuer took it (or says the credential is already not valid): the row goes
//   unsupported  there is no way to revoke it (no revokeUrl, no revocation endpoint): the row goes
//   retry        the issuer could not be asked or answered a failure: the row stays, backed off
async function revokeOutcome(server, record) {
  if (record.key) {
    if (!server.revokeUrl) return "unsupported";
    let res;
    try {
      res = await fetch(server.revokeUrl, { method: "DELETE", headers: { authorization: `Bearer ${record.key}`, accept: "application/json", "user-agent": "gateway" }, redirect: "manual", signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS) });
    } catch {
      return "retry";
    }
    res.body?.cancel?.();
    // A redirect is not the issuer taking the key: the row stays, backed off.
    if (isRedirect(res.status)) return "retry";
    return res.ok || res.status === 401 || res.status === 404 || res.status === 410 ? "done" : "retry";
  }
  let at = null;
  try {
    at = (await discover(server)).revocationEndpoint;
  } catch (e) {
    return e instanceof ConnectFailure && e.code === "unsupported" ? "unsupported" : "retry";
  }
  if (!at) return "unsupported";
  const tokens = [[record.access_token, "access_token"], ...(record.refresh_token ? [[record.refresh_token, "refresh_token"]] : [])];
  let outcome = "done";
  for (const [token, hint] of tokens) {
    if (!token) continue;
    try {
      const r = await formPost(at, { token, token_type_hint: hint, client_id: record.client_id });
      if (r.status >= 500 || r.redirected) outcome = "retry";
    } catch {
      outcome = "retry";
    }
  }
  return outcome;
}

/**
 * Tries one outbox row: its sealed credential opened, revoked at its issuer.
 * {outcome: "done" | "unsupported" | "retry", revoked: the issuer took it}.
 * A row for a server the fleet no longer declares, or one that does not open, can never be
 * revoked from here: `unsupported`. Without the connect key nothing opens: `retry`.
 */
async function drainRevocation(env, row) {
  const key = await connectKey(env);
  if (!key) return { outcome: "retry", revoked: false };
  const server = connectServers(env).find((x) => x.name === row.name);
  const record = server ? await openValue(key, row.login, row.name, row.blob) : null;
  if (!server || !record) return { outcome: "unsupported", revoked: false };
  const outcome = await revokeOutcome(server, record);
  return { outcome, revoked: outcome === "done" };
}

/**
 * One claimed outbox row, tried and settled: gone from the outbox when the issuer took it (or
 * there is nothing to take), kept and backed off when it could not be asked. `call` carries the
 * outbox ops to wherever the rows live (the Auth object, from the routes; itself, from its alarm).
 * Returns whether the issuer took the credential.
 */
async function settleRevocation(env, row, call) {
  let r;
  try {
    r = await drainRevocation(env, row);
  } catch {
    r = { outcome: "retry", revoked: false };
  }
  await call({ op: r.outcome === "retry" ? "revoke_failed" : "revoke_done", id: row.id });
  return r.revoked;
}
outbox.settle = settleRevocation;

// A request's own attempt at an outbox row it just queued (the alarm is the net under it): true
// when the issuer took the credential. Nothing here throws: the row is already safe.
async function revokeNow(env, id) {
  try {
    const row = await store(env, { op: "revoke_claim", id });
    return row ? await settleRevocation(env, row, (b) => store(env, b)) : false;
  } catch {
    return false;
  }
}

// A credential that was issued and has nowhere to be kept (the store refused it, or the row it
// would have refreshed is gone): revoked now if the issuer answers, else queued for the alarm.
async function abandonCredential(env, server, login, name, record, kind) {
  let outcome = "retry";
  try {
    outcome = await revokeOutcome(server, record);
  } catch {
    outcome = "retry";
  }
  if (outcome !== "retry") return;
  try {
    const key = await connectKey(env);
    if (key) await store(env, { op: "revoke_add", login, name, kind, blob: await sealValue(key, login, name, record) });
  } catch {
    /* the store is down as well: nothing more can be done from here */
  }
}

// ---- the routes -------------------------------------------------------------------

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (status, code, detail) => json({ error: detail, code, detail }, status);
const plain = (status, body, headers = {}) =>
  new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });

const NOT_CONFIGURED = "connect is not configured: this server holds no GATEWAY_CONNECT_KEY";

/** What every /connect route needs: the key, the public origin (the callback) and the app's origin (where a browser lands). */
async function settings(env) {
  const key = await connectKey(env);
  const pod = podSettings(env);
  const publicOrigin = originOf(env.GATEWAY_PUBLIC_ORIGIN);
  return { key, publicOrigin, appOrigin: pod.appOrigin, servers: connectServers(env) };
}

async function readJson(request) {
  try {
    return (await request.json()) ?? {};
  } catch {
    return {};
  }
}

/** What `GET /connect` answers the person `p`. */
async function connectionsOf(env, s, p) {
  const rows = await store(env, { op: "connect_list", login: p.login });
  const byName = new Map(rows.map((r) => [r.name, r]));
  // A credential the service did not take back when it was disconnected or replaced is still
  // valid there: said plainly (never the credential), with the connection or without one.
  const pending = new Set((await store(env, { op: "revoke_list", login: p.login }).catch(() => [])).map((x) => x.name));
  // A service that said this team has no access, in the last day: marked, so the app does not send the person there to fail again.
  const refused = new Set((await store(env, { op: "connect_refusals", login: p.login }).catch(() => [])).map((r) => r.name));
  return {
    servers: s.servers.map((x) => {
      const r = byName.get(x.name);
      // `service` is the display name people know it by, the same on both rows of one
      // service; `purpose` says what the row is for: the pod's agents, or the app itself. `hosted`: it is
      // the tools server beside this gateway, whose apps are the team's own (src/tools-manage.js).
      const base = { name: x.name, label: x.label, service: serviceLabel(x, s.servers), ...(serviceHost(x) ? { host: serviceHost(x) } : {}), purpose: x.api ? "app" : "agents", ...(isHosted(env, x.url) ? { hosted: true } : {}), ...(pending.has(x.name) ? { revokePending: true } : {}) };
      return r ? { ...base, connected: true, login: r.login, since: r.created_at, ...storedSummary(r.summary) } : { ...base, connected: false, ...(refused.has(x.name) ? { access: "refused" } : {}) };
    }),
  };
}

/**
 * Begins the connection of the person `p` to `server`: {url}, where their browser goes next. The server this host runs has
 * no page to show for it, so that connection is made at once and `url` is where the callback would end.
 */
async function begin(env, s, server, p) {
  // The endpoints first: a server that cannot be connected keeps no state row.
  let endpoints;
  let clientId;
  try {
    endpoints = await discover(server);
    clientId = await clientIdFor(server, endpoints, s.publicOrigin);
  } catch (e) {
    if (!(e instanceof ConnectFailure)) throw e;
    audit(server.name, p.login, `refused:${e.code}`);
    return fail(502, e.code, e.code === "unsupported" ? `${server.label} does not support connecting: it takes neither a client metadata document nor a registration, or no PKCE` : `${server.label}'s sign-in could not be discovered`);
  }
  const state = b64u(randomBytes(32));
  const { verifier, challenge } = await pkcePair();
  // The verifier is sealed like a row (under the key, for this person and
  // service), so the state table holds nothing a copied volume can use.
  // It also holds the issuer the authorization went to: the response's `iss` is held against it.
  const sealed = await sealValue(s.key, p.login, server.name, { verifier, clientId, issuerId: endpoints.issuerId, issuerParameter: endpoints.issuerParameter });
  await store(env, { op: "connect_state_put", hash: await sha256(state), login: p.login, github_id: p.github_id, name: server.name, verifier: sealed, ttl_ms: CONNECT_STATE_TTL_MS });
  const page = authorizeUrlFor(server, endpoints, { publicOrigin: s.publicOrigin, clientId, state, challenge });
  // The server this host runs has no page of its own to show for this: the person's tap in the app is the consent.
  try {
    const given = await consentHere(env, p, page, { agents: !server.api });
    return json({ url: given ? (await callback(env, s, server, server.name, given, p)).headers.get("location") : page });
  } catch (e) {
    if (!(e instanceof ToolsFailure)) throw e;
    console.error(JSON.stringify({ connect: server.name, login: p.login, outcome: "refused:failed", detail: e.message }));
    return fail(502, "failed", `${server.label} did not answer as it should`);
  }
}

const linking = new Map(); // login -> the link being made: two tabs opened together make one

/** Connects the person and their agents to the tools server this host runs, where they are not. False: it could not be done. */
function linkHosted(env, s, p) {
  const link = async () => {
    const held = new Set((await store(env, { op: "connect_list", login: p.login })).map((r) => r.name));
    for (const server of s.servers.filter((x) => isHosted(env, x.url) && !held.has(x.name))) {
      const made = await begin(env, s, server, p);
      if (!made.ok || new URL((await made.json()).url).searchParams.get("connected") !== server.name) return false;
    }
    return true;
  };
  if (!linking.has(p.login)) linking.set(p.login, link().finally(() => linking.delete(p.login)));
  return linking.get(p.login);
}

/** Handles /connect and /connect/:name[/start|/callback|/client.json]. A Response, or null when the path is not one. */
export async function connectRoutes(env, request, url) {
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "/connect" && !path.startsWith("/connect/")) return null;
  const m = /^\/connect(?:\/([^/]+)(?:\/(start|callback|client\.json))?)?$/.exec(path);
  if (!m) return fail(404, "not_found", "not found");
  const [, rawName, verb] = m;
  const s = await settings(env);
  if (!s.key) return verb === "callback" ? plain(503, NOT_CONFIGURED) : fail(503, "not_configured", NOT_CONFIGURED);
  if (!s.publicOrigin || !s.appOrigin) {
    const detail = "connect is not configured: this server knows no public origin (GATEWAY_PUBLIC_ORIGIN) or app origin (GATEWAY_APP_ORIGIN)";
    return verb === "callback" ? plain(503, detail) : fail(503, "not_configured", detail);
  }
  const name = rawName === undefined ? null : decodeURIComponent(rawName);
  const server = name === null ? null : s.servers.find((x) => x.name === name) ?? null;
  const m0 = request.method;

  // The client document is PUBLIC: the authorization server fetches it at the client id.
  if (verb === "client.json") {
    if (m0 !== "GET" && m0 !== "HEAD") return fail(405, "method_not_allowed", "the client document is read with GET");
    if (!server) return fail(404, "unknown_server", `this server lists no service named ${name}`);
    return new Response(JSON.stringify(clientDocument(server, s.publicOrigin), null, 2) + "\n", {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" },
    });
  }

  // The service sends the browser here, and a browser at this origin proves nothing: the state is
  // not bound to it (it may be someone else's, handed a link the person who started the connection
  // made). So this GET only hands the browser on to the APP, where its own session is; the
  // connection is completed by the app's signed-in call, `POST /connect/:name/callback`, below.
  if (verb === "callback" && m0 === "GET") return callbackRelay(s, server, name, url);
  if (verb === "callback" && m0 !== "POST") return plain(405, "the callback is a GET (the browser's hop) or a POST (the app's, signed in)");

  let p;
  try {
    p = await authenticate(env, request, url);
  } catch (e) {
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    throw e;
  }
  if (!p) return fail(401, "unauthorized", "sign in first");
  if (p.agent !== p.login) return fail(403, "person_only", "only a person's own token connects a service");

  // The app finishes what the browser started, as the person who is signed in there. The state row
  // names who started it: any other caller spends it and gets nothing (single use, whoever asks).
  if (verb === "callback") {
    const b = await readJson(request);
    const q = new URLSearchParams();
    for (const k of ["code", "state", "error", "iss"]) if (typeof b[k] === "string") q.set(k, b[k]);
    const res = await callback(env, s, server, name, q, p);
    return json({ location: res.headers.get("location") });
  }

  if (name === null) {
    if (m0 !== "GET" && m0 !== "POST") return fail(405, "method_not_allowed", "GET /connect lists your connections, POST /connect makes the ones this host needs no word for");
    if (m0 === "POST" && !(await linkHosted(env, s, p))) return fail(502, "connectors_unavailable", "the tools server of this host did not answer as it should");
    return json(await connectionsOf(env, s, p));
  }
  if (!server) return fail(404, "unknown_server", `this server lists no service named ${name}`);

  if (verb === "start") {
    if (m0 !== "POST") return fail(405, "method_not_allowed", "a connection starts with POST");
    // The body is read and ignored: what the connection covers is chosen at the service.
    await readJson(request);
    return begin(env, s, server, p);
  }

  if (m0 === "DELETE") {
    // The row goes and its credential enters the outbox in one write; this request tries the
    // revoke first, the Auth object's alarm keeps trying if the service does not take it.
    const gone = await store(env, { op: "connect_delete", login: p.login, name: server.name });
    if (gone.removed) {
      const revoked = gone.revocation ? await revokeNow(env, gone.revocation) : false;
      console.log(JSON.stringify({ connect: server.name, login: p.login, outcome: "disconnected", revoked }));
    }
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }
  return fail(405, "method_not_allowed", "DELETE /connect/:name ends a connection; POST /connect/:name/start begins one");
}

// The generation of the connection a person holds for a server now, or null when there is none
// (or the store cannot say: then nothing is cleared on a refusal, which is the safe side).
async function generationOf(env, login, name) {
  try {
    const { rows } = await store(env, { op: "connect_read", login });
    const row = rows.find((r) => r.name === name);
    return row ? Number(row.generation ?? 0) : null;
  } catch {
    return null;
  }
}

// The browser's hop: the query the service sent (`code`, `state`, `error`, each only if it has the
// shape of one) goes on to the app's own callback route, which has the person's session. Nothing is
// read from the store and no state row is taken here.
function callbackRelay(s, server, name, url) {
  if (!server) return plain(302, "back to the app", { location: `${s.appOrigin}/you/connectors?connect_error=unknown_server` });
  const q = new URLSearchParams();
  const state = url.searchParams.get("state") ?? "";
  if (/^[A-Za-z0-9_-]{43}$/.test(state)) q.set("state", state);
  const code = url.searchParams.get("code") ?? "";
  if (code && code.length <= 2048) q.set("code", code);
  const error = url.searchParams.get("error") ?? "";
  if (/^[A-Za-z0-9_.-]{1,64}$/.test(error)) q.set("error", error);
  // The issuer's own identifier (RFC 9207): a URL, checked against what was discovered when it is used.
  const iss = url.searchParams.get("iss") ?? "";
  if (/^[\x21-\x7e]{1,2048}$/.test(iss)) q.set("iss", iss);
  return plain(302, "on to the app", { location: `${s.appOrigin}/connect/${encodeURIComponent(name)}/callback?${q}` });
}

async function callback(env, s, server, name, q, person) {
  const back = (q) => plain(302, `back to the app`, { location: `${s.appOrigin}/you/connectors?${q}` });
  const refused = (code, login) => {
    audit(name, login ?? null, `refused:${code}`);
    // An access refusal names the service (its display name, from our own declaration): the app words it.
    const service = code === "access" && server ? `&service=${encodeURIComponent(serviceLabel(server, s.servers))}` : "";
    const host = code === "access" && server && serviceHost(server) ? `&host=${encodeURIComponent(serviceHost(server))}` : "";
    // The audit line says `issuer`; the app words the codes it knows, and an answer from another issuer is a
    // connection that did not start here.
    return back(`connect_error=${encodeURIComponent(code === "issuer" ? "state" : code)}${service}${host}`);
  };
  if (!server) return refused("unknown_server");
  const state = q.get("state") ?? "";
  // The state row first, whatever the issuer said: a callback this server did not start is refused before anything else is read.
  const row = /^[A-Za-z0-9_-]{43}$/.test(state) ? await store(env, { op: "connect_state_take", hash: await sha256(state), name: server.name }) : null;
  if (!row) return refused("state", person.login);
  // The row is spent now. It is the caller's only if the caller started it: a link handed to someone
  // else completes nothing, and no key is stored under, or delivered to, the person who made the link.
  if (row.login !== person.login) return refused("state", person.login);
  const login = row.login;
  const sealed = await openValue(s.key, login, server.name, row.verifier);
  const verifier = sealed?.verifier;
  if (typeof verifier !== "string" || typeof sealed.clientId !== "string") return refused("state", login);
  // RFC 9207: the response says which issuer it comes from, and it must be the one the request went to.
  // Checked before the code is used for anything, and required when the issuer says it sends one. A
  // state row from before the issuer was kept has no issuer to hold it against.
  const iss = q.get("iss");
  if (typeof sealed.issuerId === "string" && (iss === null ? sealed.issuerParameter === true : iss !== sealed.issuerId)) return refused("issuer", login);
  if (q.get("error")) return refused(q.get("error") === "access_denied" ? "denied" : "token", login);
  const code = q.get("code") ?? "";
  if (!code || code.length > 2048) return refused("bad_code", login);
  // The connection this callback finds on arrival: a refusal of access later clears THAT one and
  // nothing newer (another callback may finish while this one waits on the issuer).
  const held = await generationOf(env, login, server.name);
  try {
    const endpoints = await discover(server);
    const tokens = await exchangeCode(server, endpoints, { code, verifier, clientId: sealed.clientId, publicOrigin: s.publicOrigin });
    let kind;
    let value;
    let summary = null;
    if (server.mintUrl) {
      kind = "key";
      const minted = await mintKey(server, tokens.access_token, endpoints.issuer);
      value = { key: minted.key };
      summary = minted.summary;
    } else {
      kind = "oauth";
      value = tokens;
    }
    const blob = await sealValue(s.key, login, server.name, value);
    let put;
    try {
      put = await store(env, { op: "connect_put", login, github_id: row.github_id, name: server.name, kind, blob, expires_at: kind === "oauth" ? (value.expires_at ?? null) : null, summary });
    } catch (e) {
      // The credential exists at the service and nowhere here: it must not stay valid.
      await abandonCredential(env, server, login, server.name, value, kind);
      throw e;
    }
    // Connecting again replaced a connection: its credential is in the outbox, tried now.
    if (put.revocation) await revokeNow(env, put.revocation);
    audit(server.name, login, "connected");
    return back(`connected=${encodeURIComponent(server.name)}`);
  } catch (e) {
    if (e instanceof ConnectFailure) {
      // Access not granted is a finding about the team, not a failure of ours: whatever
      // this person held for the service stops working with it, so it is cleared.
      if (e.code === "access") {
        if (held !== null) {
          const gone = await store(env, { op: "connect_delete", login, name: server.name, only_generation: held, reason: "access_refused" }).catch(() => null);
          if (gone?.revocation) await revokeNow(env, gone.revocation);
        }
        await store(env, { op: "connect_refuse", login, name: server.name }).catch(() => null);
      }
      return refused(e.code, login);
    }
    console.log(JSON.stringify({ connect: server.name, login, outcome: "refused:failed", detail: String(e?.message ?? e).slice(0, 200) }));
    return refused("failed", login);
  }
}

// ---- the broker's read --------------------------------------------------------------

/**
 * A person's connections as {name, value}, decrypted for the broker, and the
 * VERSION they are (the Auth object's per-login counter, read with the rows
 * in one step): a minted key as is; an OAuth token refreshed first when a
 * refresh token is held and it expires within REFRESH_WITHIN_MS (the
 * refreshed record is stored, which moves the version past the one answered
 * -- so a pod waiting on it reads once more and gets the same token). A row
 * for a server the fleet no longer declares, or one that does not decrypt
 * (another key), is skipped. Without the key: no connections, the version
 * still the store's, so a waiting pod does not spin.
 */
export async function connectionsFor(env, login) {
  if (!LOGIN_RE.test(String(login ?? ""))) return { configured: false, version: 0, connections: [] };
  const { version, rows } = await store(env, { op: "connect_read", login });
  const key = await connectKey(env);
  if (!key) return { configured: false, version, connections: [] };
  const servers = new Map(connectServers(env).map((x) => [x.name, x]));
  const out = [];
  for (const r of rows) {
    const server = servers.get(r.name);
    // A connection to an integration is never handed to a pod, whatever the pod asks.
    if (!server || server.api) continue;
    const record = await openValue(key, login, r.name, r.blob);
    if (!record) continue;
    if (r.kind === "key") {
      if (typeof record.key === "string" && record.key) out.push({ name: r.name, value: record.key });
      continue;
    }
    const live = await liveOAuthRecord(env, key, server, login, r, record);
    if (!live) continue; // disconnected while it was being refreshed
    if (Number.isFinite(live.expires_at) && live.expires_at <= Date.now()) continue;
    if (typeof live.access_token === "string" && live.access_token) out.push({ name: r.name, value: live.access_token });
  }
  return { configured: true, version, connections: out };
}

// An OAuth row's record, refreshed first (and stored) when a refresh token is held and the access
// token expires within REFRESH_WITHIN_MS; the stored one when there is nothing to refresh or the
// issuer refuses; null when the connection was ended while the refresh was in flight.
// SINGLE FLIGHT per (person, server): readers that arrive while a refresh is running share its
// answer, so the issuer is asked once (a rotating refresh token would refuse the second).
const refreshing = new Map();
function liveOAuthRecord(env, key, server, login, row, record) {
  const expiring = Number.isFinite(record.expires_at) && record.expires_at - Date.now() < REFRESH_WITHIN_MS;
  if (!expiring || !record.refresh_token) return Promise.resolve(record);
  const id = `${login}\n${row.name}`;
  let flight = refreshing.get(id);
  if (!flight) {
    flight = renewOAuthRecord(env, key, server, login, row, record).finally(() => refreshing.delete(id));
    refreshing.set(id, flight);
  }
  return flight;
}

async function renewOAuthRecord(env, key, server, login, row, record) {
  const endpoints = await discover(server).catch(() => null);
  const fresh = endpoints ? await refreshToken(endpoints, record) : null;
  if (!fresh) return record;
  const summary = storedSummary(row.summary);
  // Stored only onto the row this refresh was made from. If the person disconnected, connected
  // again or another reader refreshed first, the row is not ours to write.
  const put = await store(env, {
    op: "connect_put",
    login,
    github_id: row.github_id,
    name: row.name,
    kind: "oauth",
    blob: await sealValue(key, login, row.name, fresh),
    expires_at: fresh.expires_at ?? null,
    summary: Object.keys(summary).length ? summary : null,
    expect_generation: Number(row.generation ?? 0),
  });
  if (!put.stale) return fresh;
  // The access token just issued belongs to nobody now. (Never the refresh token: it may be the
  // very one the row that won still holds.)
  await abandonCredential(env, server, login, row.name, { client_id: fresh.client_id, access_token: fresh.access_token }, "oauth");
  const { rows } = await store(env, { op: "connect_read", login });
  const now = rows.find((r) => r.name === row.name);
  return now ? openValue(key, login, row.name, now.blob) : null;
}

/**
 * ONE person's own connection to an integration, for the gateway's own calls on
 * their behalf (src/integrations.js): {state: "ok", server, token} -- the server
 * as declared (its `api` is the only address the token may go to) and a live
 * access token (refreshed when it is about to expire) -- or {state}: `off` (no
 * connect key), `unknown` (no such integration), `not_connected`, `expired` (the
 * token ran out and could not be refreshed: connect again). The token never
 * leaves the caller.
 */
export async function integrationConnection(env, login, name) {
  const server = connectServers(env).find((x) => x.name === name && x.api);
  if (!server) return { state: "unknown" };
  const key = await connectKey(env);
  if (!key) return { state: "off" };
  if (!LOGIN_RE.test(String(login ?? ""))) return { state: "not_connected", server };
  const { rows } = await store(env, { op: "connect_read", login });
  const row = rows.find((r) => r.name === name);
  if (!row) return { state: "not_connected", server };
  const record = await openValue(key, login, name, row.blob);
  if (!record) return { state: "not_connected", server };
  const live = await liveOAuthRecord(env, key, server, login, row, record);
  if (!live) return { state: "not_connected", server };
  if (typeof live.access_token !== "string" || !live.access_token || (Number.isFinite(live.expires_at) && live.expires_at <= Date.now())) return { state: "expired", server };
  return { state: "ok", server, token: live.access_token };
}

/** The name of the integration at `origin` (the tools server this host runs), or null when none is declared there. */
export const integrationAt = (env, origin) => connectServers(env).find((x) => x.api && new URL(x.api).origin === origin)?.name ?? null;

/**
 * Holds the broker's read while the person's version is still `since`, at
 * most `waitMs` (capped at the Auth object's 25 s); resolves the version then.
 */
export async function waitForConnections(env, login, since, waitMs) {
  if (!LOGIN_RE.test(String(login ?? ""))) return 0;
  return (await store(env, { op: "connect_wait", login, since, wait_ms: waitMs })).version;
}
