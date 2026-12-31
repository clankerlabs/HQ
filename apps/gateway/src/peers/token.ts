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
import { isObject } from "@clankerlabs/common/core/values";
import {
  base64url as toBase64url,
  randomBytes,
  unbase64,
  utf8,
} from "../shared/encoding.ts";
import { type JsonObject } from "../shared/json.ts";
import type { Peer } from "./config.ts";

/** The most a token may live, in seconds, by what it is for. */
export const MAX_LIFETIME_S = {
  call: 60,
  deliver: 60,
  follow: 60,
  membership: 300,
  statement: 300,
} as const;
/** How far a sender's clock may be ahead of the verifier's. A token that is further ahead is refused as `clock_skew`. */
const SKEW_S = 60;
/** What a request may be for. */
export const ACTS = ["call", "membership", "deliver", "follow"] as const;
export type Act = (typeof ACTS)[number];
const isAct = (v: unknown): v is Act => ACTS.some((a) => a === v);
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
const REQUEST_CLAIMS = new Set([
  "iss",
  "aud",
  "act",
  "jti",
  "iat",
  "exp",
  "board",
  "sub",
  "team",
  "label",
]);
const STATEMENT_CLAIMS = new Set([
  "iss",
  "aud",
  "sub",
  "team",
  "member",
  "jti",
  "iat",
  "exp",
]);

/** What any token of a peer says. */
interface Claims {
  readonly iss: string;
  readonly aud: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
}
export interface RequestClaims extends Claims {
  readonly act: Act;
  readonly sub?: string;
  readonly team?: string;
  readonly board?: string;
  readonly label?: string;
}
export interface StatementClaims extends Claims {
  readonly sub: string;
  readonly team: string;
  /** "unknown": the peer could not find out. */
  readonly member: boolean | "unknown";
}

/** Why a token is refused: for the log and the peer's counters. `now` is the verifier's clock, where that is the reason. */
export interface TokenRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly peer?: string;
  readonly kid?: string;
  readonly now?: number;
}
export type Verified<C> = {
  readonly ok: true;
  readonly claims: C;
  readonly peer: string;
  readonly kid: string;
};
export type PeerKeys = ReadonlyMap<string, Pick<Peer, "id" | "keys">>;

/** The bytes of a base64url text, or null when it is not one (strict: no padding, no other character). */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!B64URL.test(text) || text.length % 4 === 1) return null;
  try {
    return unbase64(text);
  } catch {
    return null;
  }
}

/** Equal, comparing every byte whatever the first difference: the answer takes the same time wherever it differs. */
export function safeEqual(a: string, b: string): boolean {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** The `kid` of a public key (its `x`, base64url): its first 12 characters. */
const kidOf = (x: string): string => x.slice(0, 12);

/** What a token says besides who signed it and when. */
type ToSign = Readonly<Record<string, string | boolean>> & {
  readonly aud: string;
};

export interface PeerIdentity {
  readonly id: string;
  readonly kid: string;
  readonly x: string;
  readonly pin: string;
  sign(
    claims: ToSign,
    options?: { now?: number; lifetimeS?: number },
  ): Promise<string>;
}

/**
 * This gateway's signing identity from its private key (PKCS#8 PEM): `{ id, kid, x, pin, sign(claims) }`. The key
 * stays in this object (the isolate's memory, where the binding already is) and is never returned or printed; `x`
 * is the public half, which is what a peer pins as `ed25519:<x>`.
 */
export async function importIdentity(
  id: string,
  pem: string,
): Promise<PeerIdentity> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  let der: Uint8Array<ArrayBuffer>;
  try {
    der = unbase64(body);
  } catch {
    throw new Error("the identity key is not a PKCS#8 PEM");
  }
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "Ed25519" },
      true,
      ["sign"],
    );
  } catch {
    throw new Error(
      "the identity key is not an Ed25519 private key in PKCS#8 form",
    );
  }
  const { x } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  if (typeof x !== "string" || x.length !== 43)
    throw new Error("the identity key has no usable public half");
  const kid = kidOf(x);
  return {
    id,
    kid,
    x,
    pin: `ed25519:${x}`,
    /** The token for these claims (`iss` is this gateway; `jti`, `iat` and `exp` are set here). */
    async sign(claims, { now = Date.now(), lifetimeS = 60 } = {}) {
      const iat = Math.floor(now / 1000);
      const full = {
        iss: id,
        ...claims,
        jti: toBase64url(randomBytes(16)),
        iat,
        exp: iat + lifetimeS,
      };
      const head = toBase64url(utf8(JSON.stringify({ alg: "EdDSA", kid })));
      const payload = toBase64url(utf8(JSON.stringify(full)));
      const sig = await crypto.subtle.sign(
        { name: "Ed25519" },
        key,
        utf8(`${head}.${payload}`),
      );
      return `${head}.${payload}.${toBase64url(sig)}`;
    },
  };
}

const keyCache = new Map<string, Promise<CryptoKey>>();
/** The verification key of a pinned public key (its `x`), imported once. */
function verifyKey(x: string): Promise<CryptoKey> {
  let k = keyCache.get(x);
  if (!k) {
    k = crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    k.catch(() => keyCache.delete(x));
    // The pins are few (50 peers, two keys each); a bound anyway.
    if (keyCache.size > 256) keyCache.clear();
    keyCache.set(x, k);
  }
  return k;
}

const refuse = (
  reason: string,
  extra: Partial<TokenRefusal> = {},
): TokenRefusal => ({ ...extra, ok: false, reason });
const isTime = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) > 0;
const matches = (v: unknown, shape: RegExp): v is string =>
  typeof v === "string" && shape.test(v);
/** A claim that may be left out, but not be anything else. */
const absentOr = (v: unknown, shape: RegExp): v is string | undefined =>
  v === undefined || matches(v, shape);

function claimsOf(raw: JsonObject): Claims | null {
  const { iss, aud, jti, iat, exp } = raw;
  return typeof iss === "string" &&
    matches(aud, ID) &&
    matches(jti, JTI) &&
    isTime(iat) &&
    isTime(exp)
    ? { iss, aud, jti, iat, exp }
    : null;
}

function requestClaims(raw: JsonObject): RequestClaims | null {
  const claims = claimsOf(raw);
  const { act, sub, team, board, label } = raw;
  if (
    !claims ||
    Object.keys(raw).some((k) => !REQUEST_CLAIMS.has(k)) ||
    !isAct(act)
  )
    return null;
  if (
    !absentOr(sub, LOGIN) ||
    !absentOr(team, TEAM) ||
    !absentOr(board, BOARD) ||
    !absentOr(label, LABEL)
  )
    return null;
  // `label` is an agent of `sub`: it names nobody alone.
  if (label !== undefined && sub === undefined) return null;
  return {
    ...claims,
    act,
    ...(sub === undefined ? {} : { sub }),
    ...(team === undefined ? {} : { team }),
    ...(board === undefined ? {} : { board }),
    ...(label === undefined ? {} : { label }),
  };
}

function statementClaims(raw: JsonObject): StatementClaims | null {
  const claims = claimsOf(raw);
  const { sub, team, member } = raw;
  if (
    !claims ||
    Object.keys(raw).some((k) => !STATEMENT_CLAIMS.has(k)) ||
    !matches(sub, LOGIN) ||
    !matches(team, TEAM)
  )
    return null;
  return typeof member === "boolean" || member === "unknown"
    ? { ...claims, sub, team, member }
    : null;
}

/** The two objects of a token and the bytes that were signed, or null when it is not one. */
function read(token: string) {
  const [h = "", c = "", s = "", ...more] =
    token.length > TOKEN_MAX_CHARS ? [] : token.split(".");
  const [header, claims, signature] = [
    fromBase64url(h),
    fromBase64url(c),
    fromBase64url(s),
  ];
  if (more.length || !header || !claims || signature?.length !== 64)
    return null;
  const parse = (bytes: Uint8Array): unknown =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
  try {
    const parts = { header: parse(header), claims: parse(claims) };
    return isObject(parts.header) && isObject(parts.claims)
      ? {
          header: parts.header,
          claims: parts.claims,
          signature,
          signed: utf8(`${h}.${c}`),
        }
      : null;
  } catch {
    return null;
  }
}

/** The claims of a token one of the pinned keys signed: nothing in them is believed before that. */
async function open(
  token: string,
  peers: PeerKeys,
): Promise<
  TokenRefusal | { ok: true; raw: JsonObject; peer: string; kid: string }
> {
  const parts = read(token);
  if (!parts) return refuse("malformed");
  const { header, claims } = parts;
  if (
    header.alg !== "EdDSA" ||
    !matches(header.kid, KID) ||
    Object.keys(header).length !== 2
  )
    return refuse("bad_header");
  const { kid } = header;
  // Who signed: the issuer's name picks WHICH pinned keys to try, and proves nothing until the signature holds.
  const peer =
    typeof claims.iss === "string" ? peers.get(claims.iss) : undefined;
  if (!peer) return refuse("unknown_issuer");
  const where = { peer: peer.id, kid };
  const pin = peer.keys.find((k) => safeEqual(k.kid, kid));
  if (!pin) return refuse("unknown_key", where);
  const signed = await verifyKey(pin.x)
    .then((key) =>
      crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        parts.signature,
        parts.signed,
      ),
    )
    .catch(() => false);
  return signed
    ? { ok: true, raw: claims, ...where }
    : refuse("bad_signature", where);
}

/** Whether a token lives now, and for no longer than what it is for allows. */
function timeRefusal(
  { iat, exp }: Claims,
  longest: number,
  now: number,
  where: Partial<TokenRefusal>,
): TokenRefusal | null {
  if (exp <= iat || exp - iat > longest) return refuse("bad_lifetime", where);
  const nowS = Math.floor(now / 1000);
  if (iat > nowS + SKEW_S) return refuse("clock_skew", { ...where, now: nowS });
  return nowS >= exp ? refuse("expired", { ...where, now: nowS }) : null;
}

interface Verifier {
  readonly peers: PeerKeys;
  /** This gateway's name. */
  readonly self: string;
  readonly now?: number;
}

/**
 * Reads the token of a request, for a route that takes these `acts`. A refusal's `reason` is one of malformed,
 * bad_header, unknown_issuer, unknown_key, bad_signature, bad_claims, wrong_audience, wrong_act, bad_lifetime,
 * clock_skew, expired.
 */
export async function verifyRequest(
  token: string,
  { peers, self, now = Date.now() }: Verifier,
  acts: readonly Act[] = ACTS,
): Promise<TokenRefusal | Verified<RequestClaims>> {
  const opened = await open(token, peers);
  if (!opened.ok) return opened;
  const { raw, peer, kid } = opened;
  const where = { peer, kid };
  const claims = requestClaims(raw);
  if (!claims) return refuse("bad_claims", where);
  if (!safeEqual(claims.aud, self)) return refuse("wrong_audience", where);
  if (!acts.includes(claims.act)) return refuse("wrong_act", where);
  return (
    timeRefusal(claims, MAX_LIFETIME_S[claims.act], now, where) ?? {
      ok: true,
      ...where,
      claims,
    }
  );
}

/** Reads the statement of the one peer that was asked: anyone else's is refused as `unknown_issuer`. */
export async function verifyStatement(
  token: string,
  { peers, self, now = Date.now() }: Verifier,
  issuer: string,
): Promise<TokenRefusal | Verified<StatementClaims>> {
  const opened = await open(token, peers);
  if (!opened.ok) return opened;
  const { raw, peer, kid } = opened;
  const where = { peer, kid };
  const claims = statementClaims(raw);
  if (!claims) return refuse("bad_claims", where);
  if (!safeEqual(claims.aud, self)) return refuse("wrong_audience", where);
  if (!safeEqual(claims.iss, issuer)) return refuse("unknown_issuer", where);
  return (
    timeRefusal(claims, MAX_LIFETIME_S.statement, now, where) ?? {
      ok: true,
      ...where,
      claims,
    }
  );
}
