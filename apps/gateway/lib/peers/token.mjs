// The token one gateway shows another: Ed25519 over WebCrypto (Node and workerd both have it), three base64url
// parts `header.claims.signature`, sent as `Authorization: Peer <token>`.
//
//   header  { alg: "EdDSA", kid }       `kid` is the first 12 characters of the signer's public key
//   claims  { iss, aud, act, jti, iat, exp, board?, sub?, team?, label? }       a REQUEST
//           { iss, aud, sub, team, member, jti, iat, exp }                      a STATEMENT (an answer to "is this person in this team")
//
// A verifier trusts the keys it has PINNED for the issuer and nothing the token carries: the `kid` only picks one
// of at most two pins (a key being replaced), an unknown `kid` is refused, and the claims are read only after the
// signature holds. Every claim has its place: an unknown claim, a wrong type or a missing one refuses the token, and
// a request is told from a statement by shape (a request has `act`, a statement `member`, never both), so one can
// never be taken for the other. A token is for ONE audience (the gateway that verifies it), carries the one thing it
// is for (`act`) and lives a minute (a statement five); the verifier answers `clock_skew` or `expired` with its own
// clock. The reason a token is refused is a short word (below): it is for the log and the peer's counters, and
// the token itself is never logged.
//
// No import: the Worker bundles this file, the launcher and the tests load it as it is.

/** The most a token may live, in seconds, by what it is for. */
export const MAX_LIFETIME_S = Object.freeze({ call: 60, deliver: 60, follow: 60, membership: 300, statement: 300 });
/** How far a sender's clock may be ahead of the verifier's. A token that is further ahead is refused as `clock_skew`. */
const SKEW_S = 60;
/** What a request may be for. */
export const ACTS = Object.freeze(["call", "membership", "deliver", "follow"]);
/** The longest token read: no token of this scheme comes near it. */
const TOKEN_MAX_CHARS = 4096;

const B64URL = /^[A-Za-z0-9_-]+$/;
const KID = /^[A-Za-z0-9_-]{4,32}$/;
const JTI = /^[A-Za-z0-9_-]{16,64}$/;
const ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const BOARD = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REQUEST_CLAIMS = new Set(["iss", "aud", "act", "jti", "iat", "exp", "board", "sub", "team", "label"]);
const STATEMENT_CLAIMS = new Set(["iss", "aud", "sub", "team", "member", "jti", "iat", "exp"]);

const encoder = new TextEncoder();

export function toBase64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url text, or null when it is not one (strict: no padding, no other character). */
export function fromBase64url(text) {
  if (typeof text !== "string" || !B64URL.test(text) || text.length % 4 === 1) return null;
  try {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Equal, comparing every byte whatever the first difference: the answer takes the same time wherever it differs. */
export function safeEqual(a, b) {
  const x = encoder.encode(String(a));
  const y = encoder.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** The `kid` of a public key (its `x`, base64url): its first 12 characters. */
const kidOf = (x) => String(x).slice(0, 12);

/**
 * This gateway's signing identity from its private key (PKCS#8 PEM): `{ id, kid, x, pin, sign(claims) }`. The key
 * stays in this object (the isolate's memory, where the binding already is) and is never returned or printed; `x`
 * is the public half, which is what a peer pins as `ed25519:<x>`.
 */
export async function importIdentity(id, pem) {
  const body = String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  let der;
  try {
    der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("the identity key is not a PKCS#8 PEM");
  }
  let key;
  try {
    key = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
  } catch {
    throw new Error("the identity key is not an Ed25519 private key in PKCS#8 form");
  }
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const x = jwk.x;
  if (typeof x !== "string" || x.length !== 43) throw new Error("the identity key has no usable public half");
  return {
    id,
    kid: kidOf(x),
    x,
    pin: `ed25519:${x}`,
    /** The token for these claims (`iss` is this gateway; `jti`, `iat` and `exp` are set here). */
    async sign(claims, { now = Date.now(), lifetimeS } = {}) {
      const iat = Math.floor(now / 1000);
      const full = { iss: id, ...claims, jti: toBase64url(crypto.getRandomValues(new Uint8Array(16))), iat, exp: iat + (lifetimeS ?? 60) };
      const head = toBase64url(encoder.encode(JSON.stringify({ alg: "EdDSA", kid: this.kid })));
      const payload = toBase64url(encoder.encode(JSON.stringify(full)));
      const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, encoder.encode(`${head}.${payload}`));
      return `${head}.${payload}.${toBase64url(new Uint8Array(sig))}`;
    },
  };
}

const keyCache = new Map();
/** The verification key of a pinned public key (its `x`), imported once. */
async function verifyKey(x) {
  let k = keyCache.get(x);
  if (!k) {
    k = crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, { name: "Ed25519" }, false, ["verify"]);
    k.catch(() => keyCache.delete(x));
    // The pins are few (50 peers, two keys each); a bound anyway.
    if (keyCache.size > 256) keyCache.clear();
    keyCache.set(x, k);
  }
  return k;
}

const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });
const isInt = (n) => Number.isSafeInteger(n) && n > 0;

/**
 * Reads a token. `peers` is the Map of pinned peers (config.mjs), `self` this gateway's name.
 * `expect` is what the caller is willing to take:
 *   kind      "request" (default) or "statement"
 *   acts      for a request, the `act` values this route takes
 *   issuer    for a statement, the one peer that was asked (a statement from anyone else is refused)
 * Answers `{ ok: true, claims, peer, kid }` or `{ ok: false, reason, peer?, kid?, now? }` where `reason` is one of
 * malformed, bad_header, unknown_issuer, unknown_key, bad_signature, bad_claims, wrong_audience, wrong_act,
 * bad_lifetime, clock_skew, expired. The verifier's `now` rides on `clock_skew` and `expired`.
 */
export async function verifyToken(token, { peers, self, expect = {}, now = Date.now() }) {
  if (typeof token !== "string" || !token || token.length > TOKEN_MAX_CHARS) return refuse("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) return refuse("malformed");
  const [h, c, s] = parts;
  const hb = fromBase64url(h);
  const cb = fromBase64url(c);
  const sig = fromBase64url(s);
  if (!hb || !cb || !sig || sig.length !== 64) return refuse("malformed");
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(hb));
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(cb));
  } catch {
    return refuse("malformed");
  }
  if (!header || typeof header !== "object" || Array.isArray(header) || !claims || typeof claims !== "object" || Array.isArray(claims)) return refuse("malformed");
  const hk = Object.keys(header);
  if (header.alg !== "EdDSA" || typeof header.kid !== "string" || !KID.test(header.kid) || hk.length !== 2) return refuse("bad_header");
  // Who signed: the issuer's name picks WHICH pinned keys to try, and proves nothing until the signature holds.
  const peer = typeof claims.iss === "string" ? peers.get(claims.iss) : undefined;
  if (!peer) return refuse("unknown_issuer");
  const pin = peer.keys.find((k) => safeEqual(k.kid, header.kid));
  if (!pin) return refuse("unknown_key", { peer: peer.id, kid: header.kid });
  let signed = false;
  try {
    signed = await crypto.subtle.verify({ name: "Ed25519" }, await verifyKey(pin.x), sig, encoder.encode(`${h}.${c}`));
  } catch {
    signed = false;
  }
  if (!signed) return refuse("bad_signature", { peer: peer.id, kid: header.kid });
  // From here the peer said it. Each claim has its type, and nothing else may be present.
  const where = { peer: peer.id, kid: header.kid };
  const kind = expect.kind ?? "request";
  const allowed = kind === "statement" ? STATEMENT_CLAIMS : REQUEST_CLAIMS;
  if (Object.keys(claims).some((k) => !allowed.has(k))) return refuse("bad_claims", where);
  if (kind === "statement" ? "act" in claims : "member" in claims) return refuse("bad_claims", where);
  if (!isInt(claims.iat) || !isInt(claims.exp) || typeof claims.jti !== "string" || !JTI.test(claims.jti)) return refuse("bad_claims", where);
  if (typeof claims.aud !== "string" || !ID.test(claims.aud)) return refuse("bad_claims", where);
  for (const [name, re] of [["sub", LOGIN], ["team", TEAM], ["board", BOARD], ["label", LABEL]]) {
    if (name in claims && (typeof claims[name] !== "string" || !re.test(claims[name]))) return refuse("bad_claims", where);
  }
  if (kind === "statement") {
    if (typeof claims.sub !== "string" || typeof claims.team !== "string" || !(claims.member === true || claims.member === false || claims.member === "unknown")) return refuse("bad_claims", where);
  } else {
    if (typeof claims.act !== "string" || !ACTS.includes(claims.act)) return refuse("bad_claims", where);
    // `label` is an agent of `sub`: it names nobody alone.
    if ("label" in claims && !("sub" in claims)) return refuse("bad_claims", where);
  }
  if (!safeEqual(claims.aud, self)) return refuse("wrong_audience", where);
  if (kind === "statement") {
    if (expect.issuer !== undefined && !safeEqual(claims.iss, expect.issuer)) return refuse("unknown_issuer", where);
  } else if (!(expect.acts ?? ACTS).includes(claims.act)) return refuse("wrong_act", where);
  const max = MAX_LIFETIME_S[kind === "statement" ? "statement" : claims.act];
  if (claims.exp <= claims.iat || claims.exp - claims.iat > max) return refuse("bad_lifetime", where);
  const nowS = Math.floor(now / 1000);
  if (claims.iat > nowS + SKEW_S) return refuse("clock_skew", { ...where, now: nowS });
  if (nowS >= claims.exp) return refuse("expired", { ...where, now: nowS });
  return { ok: true, claims, peer: peer.id, kid: header.kid };
}
