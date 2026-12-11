/**
 * The canonical credential of every product built on this package is an OPAQUE bearer token: random
 * bytes, kept only as its SHA-256 hex digest, compared in constant time. Better Auth is the
 * login layer; the token a session bridge mints after it is what every request carries.
 * WebCrypto only, so this runs on Node, a Worker and workerd alike (`./node` has the
 * synchronous Node forms the same digests come out of).
 */
import { constantTimeEqual } from "../core/compare.js";

const HEX = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15]!;
  return out;
}

/** `prefix` + `bytes` random bytes as hex (`ck_` + 24 bytes is an API key, 32 bytes a session token). */
export function generateToken(bytes = 32, prefix = ""): string {
  // 128 bits is the least a bearer secret may have: a short one is guessable.
  if (!Number.isInteger(bytes) || bytes < 16)
    throw new RangeError("a token needs at least 16 random bytes");
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return prefix + bytesToHex(buf);
}

/** The SHA-256 hex digest a token is stored as. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return bytesToHex(new Uint8Array(digest));
}

/** Does `token` hash to `storedHash`? Constant time over the digests. */
export async function verifyToken(
  token: string,
  storedHash: string,
): Promise<boolean> {
  return constantTimeEqual(await hashToken(token), storedHash);
}
