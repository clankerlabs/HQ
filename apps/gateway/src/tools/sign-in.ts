// Signing people in to the tools server this host runs (src/tools/settings.ts). The gateway is a small OpenID Connect
// provider with exactly one client, the tools server: authorization code, PKCE S256, one use, 60 seconds. Whoever this
// gateway admits is let in there without an invitation or a password.
//
//   GET  /sign-in/.well-known/openid-configuration   public: the discovery document
//   GET  /sign-in/jwks                               public: the key ID tokens are signed with
//   POST /sign-in/authorize {the query}              the app's call for the signed-in person: {location}
//   POST /sign-in/token                              the tools server's, with its secret: {id_token}
//
// The browser's address is the app's (`<app origin>/auth/tools`): the person's session is there. What people do most there
// needs no page of it at all: src/tools/routes.ts.
//
// NOTHING OF A CODE IS STORED but its ticket (src/auth/tickets.ts). What the ID token must repeat travels in the code
// itself, and the ticket is bound to its digest, so a changed one opens nothing.
//
// THE SIGNING KEY is an Ed25519 key derived from GATEWAY_BROKER_SECRET, like this server's other keys: the same after a
// restart and on every node, and a new one when that secret is rotated.
import { authStore } from "../auth/client.ts";
import { AuthError } from "../auth/errors.ts";
import { isPerson, type Principal, requirePerson } from "../auth/principal.ts";
import type { Env, Settings } from "../env.ts";
import {
  base64url,
  concat,
  hmac,
  randomBytes,
  sha256,
  unbase64Text,
  utf8,
} from "../shared/encoding.ts";
import { errorAnswer, fail, json } from "../shared/http.ts";
import { at, parseJson, readObject, string } from "../shared/json.ts";
import {
  memberEmail,
  memberId,
  type ToolsSettings,
  toolsSettings,
} from "./settings.ts";

const ID_TOKEN_SECONDS = 300;
/** The most a value of the authorization request may hold: it travels in the code. */
const MAX_VALUE = 512;
const PERSON_ONLY = "only a person's own token signs in to the tools server";

// ---- the key --------------------------------------------------------------------------

// An Ed25519 private key in PKCS#8 is this prefix and the 32-byte seed (RFC 8410).
const PKCS8_ED25519 = Uint8Array.of(
  0x30,
  0x2e,
  0x02,
  0x01,
  0x00,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x04,
  0x22,
  0x04,
  0x20,
);

interface SigningKey {
  readonly privateKey: CryptoKey;
  readonly jwk: {
    readonly kty: "OKP";
    readonly crv: "Ed25519";
    readonly x: string;
    readonly kid: string;
    readonly use: "sig";
    readonly alg: "EdDSA";
  };
}

async function deriveKey(secret: string): Promise<SigningKey> {
  const seed = new Uint8Array(await hmac(secret, "factory-sign-in"));
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    concat(PKCS8_ED25519, seed),
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const x = string(
    ((await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey).x,
  );
  // The key's id is its RFC 7638 thumbprint, so a new key is a new id.
  const kid = base64url(
    await crypto.subtle.digest(
      "SHA-256",
      utf8(JSON.stringify({ crv: "Ed25519", kty: "OKP", x })),
    ),
  );
  return {
    privateKey,
    jwk: { kty: "OKP", crv: "Ed25519", x, kid, use: "sig", alg: "EdDSA" },
  };
}

let kept: { secret: string; key: Promise<SigningKey> } | null = null;
function signingKey(env: Settings): Promise<SigningKey> {
  const secret = env.GATEWAY_BROKER_SECRET ?? "";
  if (kept?.secret !== secret) kept = { secret, key: deriveKey(secret) };
  return kept.key;
}

const encoded = (value: object): string =>
  base64url(utf8(JSON.stringify(value)));

async function idToken(env: Settings, claims: object): Promise<string> {
  const { privateKey, jwk } = await signingKey(env);
  const head = `${encoded({ alg: "EdDSA", typ: "JWT", kid: jwk.kid })}.${encoded(claims)}`;
  return `${head}.${base64url(await crypto.subtle.sign("Ed25519", privateKey, utf8(head)))}`;
}

// ---- the routes -----------------------------------------------------------------------

const PUBLIC = { "cache-control": "public, max-age=300" };

/** Handles /sign-in/*. A Response, or null when the path is not one. */
export async function signInRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/sign-in/")) return null;
  const settings = toolsSettings(env);
  if (!settings)
    return fail(404, "not_found", "this host runs no tools server");
  switch (`${request.method} ${url.pathname.slice("/sign-in".length)}`) {
    case "GET /.well-known/openid-configuration":
      return json(discoveryDocument(settings), 200, PUBLIC);
    case "GET /jwks":
      return json({ keys: [(await signingKey(env)).jwk] }, 200, PUBLIC);
    case "POST /authorize":
      try {
        const principal = await requirePerson(env, request, url, PERSON_ONLY);
        const asked = await readObject(request);
        return json({
          location: await signInCode(
            env,
            settings,
            principal,
            (name) => asked[name],
          ),
        });
      } catch (e) {
        return errorAnswer("sign-in", e);
      }
    case "POST /token":
      return token(env, settings, request);
    default:
      return fail(404, "not_found", "not found");
  }
}

const discoveryDocument = (settings: ToolsSettings) => ({
  issuer: settings.issuer,
  authorization_endpoint: settings.authorize,
  token_endpoint: `${settings.issuer}/token`,
  jwks_uri: `${settings.issuer}/jwks`,
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["EdDSA"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: [
    "client_secret_basic",
    "client_secret_post",
  ],
  scopes_supported: ["openid", "email", "profile"],
});

const codePurpose = async (details: string): Promise<string> =>
  `sign-in:${await sha256(details)}`;

/**
 * Where a sign-in request of the tools server's goes back to, with a code for the person `p`. `read(name)` is a value of the
 * request. Refused with an AuthError. Only a person's own token signs in: an agent's signs nobody in.
 */
export async function signInCode(
  env: Env,
  settings: ToolsSettings,
  principal: Principal,
  read: (name: string) => unknown,
): Promise<string> {
  if (!isPerson(principal))
    throw new AuthError(403, "person_only", PERSON_ONLY);
  const value = (name: string): string => {
    const v = string(read(name));
    return v.length <= MAX_VALUE ? v : "";
  };
  // A request that does not come from the one client is answered here, never sent on to an address it names.
  if (
    value("client_id") !== settings.clientId ||
    value("redirect_uri") !== settings.callback
  )
    throw new AuthError(
      400,
      "bad_client",
      "this sign-in was not started by the tools server",
    );
  if (
    value("response_type") !== "code" ||
    value("code_challenge_method") !== "S256" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value("code_challenge"))
  )
    throw new AuthError(
      400,
      "bad_request",
      "the sign-in request is not a code request with PKCE S256",
    );
  const details = encoded({
    challenge: value("code_challenge"),
    nonce: value("nonce"),
  });
  const { ticket } = await authStore(env).tickets.issue(
    await codePurpose(details),
    principal,
  );
  const to = new URL(settings.callback);
  to.searchParams.set("code", `${ticket}.${details}`);
  to.searchParams.set("state", value("state"));
  to.searchParams.set("iss", settings.issuer);
  return to.toString();
}

/** The client's id and secret, from the header or the form (RFC 6749 section 2.3.1). */
function clientOf(
  request: Request,
  form: URLSearchParams,
): { id: string; secret: string } {
  const [, basic] =
    /^Basic ([A-Za-z0-9+/=]+)$/i.exec(
      request.headers.get("authorization") ?? "",
    ) ?? [];
  if (!basic)
    return {
      id: form.get("client_id") ?? "",
      secret: form.get("client_secret") ?? "",
    };
  try {
    const [id = "", ...secret] = atob(basic).split(":");
    return {
      id: decodeURIComponent(id),
      secret: decodeURIComponent(secret.join(":")),
    };
  } catch {
    return { id: "", secret: "" };
  }
}

async function token(
  env: Env,
  settings: ToolsSettings,
  request: Request,
): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const client = clientOf(request, form);
  // Digests are compared, so the time this takes says nothing about the secret.
  if (
    client.id !== settings.clientId ||
    (await sha256(client.secret)) !== (await sha256(settings.secret))
  )
    return json({ error: "invalid_client" }, 401);
  if (form.get("grant_type") !== "authorization_code")
    return json({ error: "unsupported_grant_type" }, 400);
  const [ticket = "", details = ""] = (form.get("code") ?? "").split(".");
  const store = authStore(env);
  const person = await store.tickets.take(ticket, await codePurpose(details));
  if (!person) return json({ error: "invalid_grant" }, 400);
  const asked = parseJson(unbase64Text(details));
  const proof = base64url(
    await crypto.subtle.digest(
      "SHA-256",
      utf8(form.get("code_verifier") ?? ""),
    ),
  );
  if (
    proof !== at(asked, "challenge") ||
    form.get("redirect_uri") !== settings.callback
  )
    return json({ error: "invalid_grant" }, 400);
  const sub = memberId(person.github_id, await store.toolsPeople.enter(person));
  const now = Math.floor(Date.now() / 1000);
  const nonce = at(asked, "nonce");
  const signed = await idToken(env, {
    iss: settings.issuer,
    sub,
    aud: settings.clientId,
    iat: now,
    exp: now + ID_TOKEN_SECONDS,
    ...(nonce ? { nonce } : {}),
    email: memberEmail(settings, sub),
    email_verified: true,
    name: person.login,
    preferred_username: person.login,
  });
  // The access token opens nothing here: the protocol asks for one, and this provider has no other API.
  return json({
    access_token: base64url(randomBytes(32)),
    token_type: "Bearer",
    expires_in: ID_TOKEN_SECONDS,
    scope: "openid email profile",
    id_token: signed,
  });
}
