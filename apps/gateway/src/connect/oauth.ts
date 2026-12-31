// This server as the OAUTH CLIENT of a service: authorization code and PKCE, a PUBLIC client with no secret, one per
// service.
//
// THE CLIENT ID IS A URL this server serves (OAuth Client ID Metadata Documents, the MCP authorization spec's preferred
// way), so there is nothing to register and nothing to store, and every host, with its own GATEWAY_PUBLIC_ORIGIN, is its
// own client with no setup. An issuer that takes no such document and offers a `registration_endpoint` is asked for an id
// instead (RFC 7591, the spec's other way): one client per connection, its id sealed with the state row and then with the
// tokens it got, and remembered nowhere else.
import { messageOf } from "@clankerlabs/common/core/values";
import { base64url, randomBytes, utf8 } from "../shared/encoding.ts";
import { at, type JsonObject, readObject } from "../shared/json.ts";
import type { Endpoints } from "./discovery.ts";
import { ConnectFailure, type FailureCode } from "./failure.ts";
import type { ConnectServer } from "./servers.ts";
import { mintSummary, type Summary } from "./summary.ts";
import type { OAuthTokens } from "./vault.ts";

/** How long a call to a service may take before it counts as unreachable. */
const TIMEOUT_MS = 10_000;
const MAX_KEY_LENGTH = 16 * 1024;
/** The codes a service answers 403 with when the person's team has been given no access to it (or no longer has it). */
const ACCESS_CODES: readonly unknown[] = [
  "ACCESS_REQUIRED",
  "ORG_MEMBERSHIP_REQUIRED",
];

const callbackUrl = (publicOrigin: string, name: string): string =>
  `${publicOrigin}/connect/${name}/callback`;
const clientIdUrl = (publicOrigin: string, name: string): string =>
  `${publicOrigin}/connect/${name}/client.json`;

/** What an authorization server reads at the client id. */
export function clientDocument(server: ConnectServer, publicOrigin: string) {
  return {
    client_id: clientIdUrl(publicOrigin, server.name),
    client_name: `${server.label} on ${new URL(publicOrigin).host}`,
    client_uri: publicOrigin,
    redirect_uris: [callbackUrl(publicOrigin, server.name)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    // No scopes declared, no `scope` member: an empty string would ask for nothing by name.
    ...(server.scopes.length ? { scope: server.scopes.join(" ") } : {}),
  };
}

/** PKCE (RFC 7636): a 43-character verifier and its S256 challenge. */
export async function pkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const verifier = base64url(randomBytes(32));
  return {
    verifier,
    challenge: base64url(await crypto.subtle.digest("SHA-256", utf8(verifier))),
  };
}

/** What a service answered. A redirect is never followed (the request carries a credential) and is a failure of its own. */
export interface Answered {
  readonly status: number;
  readonly ok: boolean;
  readonly redirected: boolean;
  readonly body: JsonObject;
}

export async function call(
  url: string,
  code: FailureCode,
  init: {
    method: "POST" | "DELETE";
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<Answered> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        accept: "application/json",
        "user-agent": "gateway",
        ...init.headers,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ConnectFailure(
      code,
      `could not reach ${new URL(url).host}: ${messageOf(e)}`,
    );
  }
  const { status, ok } = response;
  const redirected = status >= 300 && status < 400;
  if (!redirected)
    return { status, ok, redirected, body: await readObject(response) };
  await response.body?.cancel();
  return { status, ok, redirected, body: {} };
}

/** A form, answered as JSON (the token and the revocation endpoint). */
export const postForm = (
  url: string,
  form: Record<string, string>,
): Promise<Answered> =>
  call(url, "token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });

/**
 * Is this the service saying "your team has no access here"? Any other 403 (a missing scope, a workspace the key does not
 * cover) is not, and is never read as one.
 */
export const isAccessRefusal = ({
  status,
  body,
}: {
  readonly status: number;
  readonly body: unknown;
}): boolean =>
  status === 403 && ACCESS_CODES.includes(at(body, "error", "code"));

/** The client id one connection uses: our document's address, or the id the issuer gives the client it describes. */
export async function clientIdFor(
  server: ConnectServer,
  { registrationEndpoint }: Endpoints,
  publicOrigin: string,
): Promise<string> {
  // The issuer names the client itself, so the document's own id is left out.
  const { client_id, ...client } = clientDocument(server, publicOrigin);
  if (!registrationEndpoint) return client_id;
  const { ok, status, body } = await call(registrationEndpoint, "discovery", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(client),
  });
  const id = ok ? body.client_id : null;
  if (typeof id !== "string" || !/^[\x21-\x7e]{1,512}$/.test(id))
    throw new ConnectFailure(
      "discovery",
      `the registration endpoint answered ${status} with no client id`,
    );
  return id;
}

/** Where the person's browser goes to agree. */
export function authorizeUrlFor(
  server: ConnectServer,
  endpoints: Endpoints,
  asked: {
    publicOrigin: string;
    clientId: string;
    state: string;
    challenge: string;
  },
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  const query = {
    response_type: "code",
    client_id: asked.clientId,
    redirect_uri: callbackUrl(asked.publicOrigin, server.name),
    resource: endpoints.resource,
    ...(server.scopes.length ? { scope: server.scopes.join(" ") } : {}),
    state: asked.state,
    code_challenge: asked.challenge,
    code_challenge_method: "S256",
  };
  for (const [name, value] of Object.entries(query))
    url.searchParams.set(name, value);
  return url.toString();
}

/** The tokens of an answer, or null when it holds none. */
function tokensOf(
  { ok, body }: Answered,
  previous: { client_id: string; refresh_token?: string },
): OAuthTokens | null {
  if (!ok || typeof body.access_token !== "string" || !body.access_token)
    return null;
  const refresh_token =
    typeof body.refresh_token === "string" && body.refresh_token
      ? body.refresh_token
      : previous.refresh_token;
  const seconds = Number(body.expires_in);
  return {
    client_id: previous.client_id,
    access_token: body.access_token,
    ...(refresh_token ? { refresh_token } : {}),
    ...(seconds > 0 && Number.isFinite(seconds)
      ? { expires_at: Date.now() + seconds * 1000 }
      : {}),
  };
}

/** The code of a callback, exchanged for tokens. */
export async function exchangeCode(
  server: ConnectServer,
  endpoints: Endpoints,
  grant: {
    code: string;
    verifier: string;
    clientId: string;
    publicOrigin: string;
  },
): Promise<OAuthTokens> {
  const answer = await postForm(endpoints.tokenEndpoint, {
    grant_type: "authorization_code",
    code: grant.code,
    code_verifier: grant.verifier,
    redirect_uri: callbackUrl(grant.publicOrigin, server.name),
    client_id: grant.clientId,
    resource: endpoints.resource,
  });
  if (answer.body.error === "invalid_grant")
    throw new ConnectFailure("bad_code", "the code is used up or expired");
  if (isAccessRefusal(answer))
    throw new ConnectFailure(
      "access",
      "the token endpoint says this team has no access",
    );
  const tokens = tokensOf(answer, { client_id: grant.clientId });
  if (!tokens)
    throw new ConnectFailure(
      "token",
      `the token endpoint answered ${answer.status}`,
    );
  return tokens;
}

/** New tokens for a refresh token, or null when the issuer gives none. */
export async function refreshTokens(
  endpoints: Endpoints,
  held: OAuthTokens & { refresh_token: string },
): Promise<OAuthTokens | null> {
  const answer = await postForm(endpoints.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: held.refresh_token,
    client_id: held.client_id,
    resource: endpoints.resource,
  });
  return tokensOf(answer, held);
}

/**
 * The durable key the server mints for this person at its `mintUrl`, for their OAuth bearer (used once and dropped), and
 * what it says beside it. The service decides what the key covers; nothing here names a workspace.
 */
export async function mintKey(
  server: ConnectServer,
  mintUrl: string,
  accessToken: string,
  issuer: string,
): Promise<{ key: string; summary: Summary | null }> {
  const answer = await call(mintUrl, "mint", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  if (answer.redirected)
    throw new ConnectFailure(
      "mint",
      `the mint endpoint answered a redirect (${answer.status}), which is not followed`,
    );
  if (isAccessRefusal(answer))
    throw new ConnectFailure(
      "access",
      "the mint endpoint says this team has no access",
    );
  const { key } = answer.body;
  if (
    !answer.ok ||
    typeof key !== "string" ||
    !key ||
    key.length > MAX_KEY_LENGTH
  )
    throw new ConnectFailure(
      "mint",
      `the mint endpoint answered ${answer.status} with no key`,
    );
  return { key, summary: mintSummary(answer.body, server, issuer) };
}
