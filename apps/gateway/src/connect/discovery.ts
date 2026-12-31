// The OAuth endpoints of a service, DISCOVERED from its MCP address in the order the MCP authorization spec defines (this
// is the spec's list, not a fallback of ours):
//
//   0. one unauthenticated request to the address: a 401 whose `WWW-Authenticate` names a `resource_metadata` URL (https,
//      on the address's own host) is where RFC 9728 metadata is read first;
//   1. RFC 9728 protected-resource metadata: that URL, else `<origin>/.well-known/oauth-protected-resource<path>`, then
//      the same without the path. Its `resource` must name the address (the root document may name its origin), or it is
//      not used (section 3.3); its `authorization_servers[0]` is the issuer;
//   2. RFC 8414 / OIDC metadata of that issuer: `/.well-known/oauth-authorization-server<path>`,
//      `/.well-known/openid-configuration<path>`, `<path>/.well-known/openid-configuration`.
//
// Each fetch follows no redirect, has a time limit and a byte limit and takes JSON only; a 4xx moves on to the next
// document of the list, anything else is `discovery`. A success is kept for an hour in this isolate.
//
// WHERE THIS SERVER MAY GO: every endpoint found must be on the address's own host or on the issuer's, and every URL is
// https (plain http on this machine only when the address is itself there: a test double). The network is the second
// fence: workerd's outbound service (src/server/serve.ts) reaches public addresses only, and private ones only when a
// CONFIGURED URL is on this machine. So a document can name another public host of the issuer's, never widen what this
// server reaches.
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import { readBounded } from "../shared/body.ts";
import { type JsonObject, list, parseJson, string } from "../shared/json.ts";
import { ConnectFailure } from "./failure.ts";
import { type ConnectServer, discoveredUrl } from "./servers.ts";

export interface Endpoints {
  readonly issuer: string;
  /** The identifier the issuer gives itself: what an authorization response's `iss` must equal. */
  readonly issuerId: string;
  /** Whether the issuer says that it sends one (RFC 9207): it is then required. */
  readonly issuerParameter: boolean;
  /** The identifier the server gives itself (RFC 8707): every request names it, so a token is issued for that server. */
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  /** Where the issuer hands out client ids, or null: the id is then the address of our client document. */
  readonly registrationEndpoint: string | null;
}

const KEPT_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
const MAX_BYTES = 64 * 1024;
const JSON_TYPE_RE = /^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i;

const known = new Map<
  string,
  { url: string; at: number; endpoints: Endpoints }
>();

/** `<origin>/.well-known/<suffix><path>`: how RFC 8414 and 9728 put a path in (a trailing slash dropped). */
function wellKnown(base: string, suffix: string): string {
  const { origin, pathname } = new URL(base);
  return `${origin}/.well-known/${suffix}${pathname.replace(/\/+$/, "")}`;
}

/** One document, or null for a 4xx: the next one of the list is asked. */
async function fetchDocument(url: string): Promise<JsonObject | null> {
  const failure = (what: string) =>
    new ConnectFailure("discovery", `${url} ${what}`);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "gateway" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ConnectFailure(
      "discovery",
      `could not reach ${new URL(url).host}: ${messageOf(e)}`,
    );
  }
  if (
    response.status !== 200 ||
    !JSON_TYPE_RE.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel();
    if (response.status >= 400 && response.status < 500) return null;
    throw failure(
      response.status === 200 ? "is not JSON" : `answered ${response.status}`,
    );
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readBounded(response.body, MAX_BYTES);
  } catch (e) {
    throw failure(`was cut off: ${messageOf(e)}`);
  }
  if (!bytes) throw failure("is too large");
  const document = parseJson(new TextDecoder().decode(bytes));
  if (!isObject(document)) throw failure("is not a JSON object");
  return document;
}

/** The first document of a list that answers. */
async function firstDocument(
  urls: readonly string[],
): Promise<{ url: string; document: JsonObject }> {
  for (const url of urls) {
    const document = await fetchDocument(url);
    if (document) return { url, document };
  }
  throw new ConnectFailure("discovery", `none of ${urls.join(", ")} answered`);
}

const sameIdentifier = (a: unknown, b: string): boolean =>
  typeof a === "string" && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * The `resource_metadata` URL of the Bearer challenge in a `WWW-Authenticate` header, or null. A header is a list of
 * challenges, each a scheme and its `name=value` parameters (a value is a token or a quoted string); only the Bearer
 * challenge's parameter counts.
 */
export function resourceMetadataOf(header: string | null): string | null {
  if (header === null) return null;
  let scheme: string | null = null;
  for (const [match, word = "", quoted, bare] of header.matchAll(
    /[\s,]*([^\s,="]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*)))?/gy,
  )) {
    const value = quoted ?? bare;
    if (value === undefined) scheme = word.toLowerCase();
    else if (scheme === "bearer" && word.toLowerCase() === "resource_metadata")
      return value.replace(/\\(.)/g, "$1");
    if (match === "") break;
  }
  return null;
}

/**
 * The metadata URL the server's own 401 names, when it may be used: one unauthenticated request to the address, its body
 * never read. Any other answer, or none, is null: the well-known documents are asked instead.
 */
async function challengedMetadataUrl({
  url,
}: ConnectServer): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "user-agent": "gateway",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "gateway", version: "0" },
        },
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.status !== 401) return null;
    const named = discoveredUrl(
      resourceMetadataOf(response.headers.get("www-authenticate")),
      url,
    );
    return named && new URL(named).host === new URL(url).host ? named : null;
  } catch {
    return null;
  }
}

/** What the server says of itself: which resource it is, and who issues its tokens. */
async function resourceOf(
  server: ConnectServer,
): Promise<{ resource: string; issuer: string }> {
  const { origin, host } = new URL(server.url);
  const named = await challengedMetadataUrl(server);
  const root = `${origin}/.well-known/oauth-protected-resource`;
  const { url, document } = await firstDocument([
    ...new Set([
      ...(named ? [named] : []),
      wellKnown(server.url, "oauth-protected-resource"),
      root,
    ]),
  ]);
  const { resource } = document;
  if (
    typeof resource !== "string" ||
    (!sameIdentifier(resource, server.url) &&
      !(url === root && sameIdentifier(resource, origin)))
  )
    throw new ConnectFailure(
      "discovery",
      `the metadata at ${host} describes ${typeof resource === "string" ? "another resource" : "no resource"}`,
    );
  const [first] = list(document.authorization_servers);
  if (first === undefined)
    throw new ConnectFailure(
      "unsupported",
      `${server.url} names no authorization server`,
    );
  const issuer = discoveredUrl(first, server.url);
  if (!issuer || new URL(issuer).search)
    throw new ConnectFailure(
      "discovery",
      `${server.url}'s authorization server is not an https URL`,
    );
  return { resource, issuer };
}

async function ask(server: ConnectServer): Promise<Endpoints> {
  const { resource, issuer } = await resourceOf(server);
  const { origin, host, pathname } = new URL(issuer);
  const issuerPath = pathname.replace(/\/+$/, "");
  const { document: meta } = await firstDocument([
    wellKnown(issuer, "oauth-authorization-server"),
    wellKnown(issuer, "openid-configuration"),
    ...(issuerPath
      ? [`${origin}${issuerPath}/.well-known/openid-configuration`]
      : []),
  ]);
  // RFC 8414 section 3.3: the document is the issuer's own, or it is not used.
  if (!sameIdentifier(meta.issuer, issuer))
    throw new ConnectFailure(
      "discovery",
      `the metadata at ${host} names another issuer`,
    );
  const hosts = [new URL(server.url).host, host];
  const endpoint = (key: string): string => {
    const url = discoveredUrl(meta[key], server.url);
    if (!url)
      throw new ConnectFailure(
        "discovery",
        `the issuer's ${key} is not an https URL`,
      );
    if (!hosts.includes(new URL(url).host))
      throw new ConnectFailure(
        "discovery",
        `the issuer's ${key} is on ${new URL(url).host}, neither the server's host nor the issuer's`,
      );
    return url;
  };
  const optional = (key: string): string | null =>
    meta[key] == null ? null : endpoint(key);
  const authorizationEndpoint = endpoint("authorization_endpoint");
  const tokenEndpoint = endpoint("token_endpoint");
  const revocationEndpoint = optional("revocation_endpoint");
  if (!list(meta.code_challenge_methods_supported).includes("S256"))
    throw new ConnectFailure(
      "unsupported",
      "the issuer does not take PKCE S256",
    );
  // The issuer reads our document, or it hands out client ids: its metadata alone says which.
  const readsDocuments = meta.client_id_metadata_document_supported === true;
  const registrationEndpoint = readsDocuments
    ? null
    : optional("registration_endpoint");
  if (!readsDocuments && !registrationEndpoint)
    throw new ConnectFailure(
      "unsupported",
      "the issuer takes neither a client metadata document nor a client registration",
    );
  return {
    issuer,
    issuerId: string(meta.issuer),
    issuerParameter:
      meta.authorization_response_iss_parameter_supported === true,
    resource,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    registrationEndpoint,
  };
}

/**
 * The server's OAuth endpoints. Throws a ConnectFailure: `discovery` (a document missing, refused, malformed, or naming an
 * endpoint off the two hosts) or `unsupported` (the issuer takes neither a client metadata document nor a registration, or
 * not PKCE S256).
 */
export async function discover(
  server: ConnectServer,
  { now = Date.now() } = {},
): Promise<Endpoints> {
  const kept = known.get(server.name);
  if (kept?.url === server.url && now - kept.at < KEPT_MS)
    return kept.endpoints;
  const endpoints = await ask(server);
  known.set(server.name, { url: server.url, at: now, endpoints });
  return endpoints;
}
