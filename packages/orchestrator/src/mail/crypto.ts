/**
 * The mail service's cryptography on WebCrypto alone, so the SAME code runs in
 * the service Worker and in the program (Node 22's global `crypto.subtle`).
 *
 * - Webhooks are signed with the service's Ed25519 key; a client verifies with
 *   the PUBLIC key, a plain output. No secret is shared between the service and
 *   any client.
 * - A secret a client must hand the service (its anti-abuse widget's key) is
 *   SEALED to the service's X25519 public key: an ephemeral X25519 key, HKDF
 *   over the shared secret, AES-256-GCM. Only the service can open it.
 * - Both private keys come from a 32-byte seed (sha256 of a generated secret),
 *   so the component derives the public halves without a key-generation step.
 */

import type { webcrypto } from "node:crypto";

// The WebCrypto types, named once: this package compiles without the DOM lib,
// and the import is type-only, so nothing of `node:crypto` reaches a bundle.
type CryptoKey = webcrypto.CryptoKey;
type CryptoKeyPair = webcrypto.CryptoKeyPair;
type BufferSource = webcrypto.BufferSource;
type KeyUsage = webcrypto.KeyUsage;
type JsonWebKey = webcrypto.JsonWebKey;

const subtle = () => globalThis.crypto.subtle;

const ED25519_PKCS8_PREFIX = "302e020100300506032b657004220420";
const X25519_PKCS8_PREFIX = "302e020100300506032b656e04220420";
const SEAL_INFO = "orchestrator-mail-seal-v1";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

function b64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return new Uint8Array(
    await subtle().digest("SHA-256", bytes as BufferSource),
  );
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256(data));
}

/** Compare two strings without leaking where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** The 32-byte seed a keypair is derived from: sha256 of a generated secret. */
export function seedFrom(secret: string): Promise<Uint8Array> {
  return sha256(secret);
}

async function importSeed(
  seed: Uint8Array,
  prefix: string,
  algorithm: "Ed25519" | "X25519",
  usages: KeyUsage[],
): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  if (seed.length !== 32) throw new Error("a key seed is 32 bytes");
  const pkcs8 = concat(hexToBytes(prefix), seed);
  const privateKey = await subtle().importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: algorithm },
    true,
    usages,
  );
  const jwk = (await subtle().exportKey("jwk", privateKey)) as JsonWebKey;
  return { privateKey, publicKey: jwk.x! };
}

/** The webhook signing key: private for the service, `publicKey` (base64url) for every client. */
export function signingKeyFromSeed(seed: Uint8Array) {
  return importSeed(seed, ED25519_PKCS8_PREFIX, "Ed25519", ["sign"]);
}

/** The sealing key: private for the service, `publicKey` (base64url) for every client. */
export function sealingKeyFromSeed(seed: Uint8Array) {
  return importSeed(seed, X25519_PKCS8_PREFIX, "X25519", ["deriveBits"]);
}

export async function sign(
  privateKey: CryptoKey,
  message: string,
): Promise<string> {
  const sig = await subtle().sign(
    { name: "Ed25519" },
    privateKey,
    utf8(message) as BufferSource,
  );
  return b64url(new Uint8Array(sig));
}

export async function verify(
  publicKey: string,
  message: string,
  signature: string,
): Promise<boolean> {
  try {
    const key = await subtle().importKey(
      "raw",
      fromB64url(publicKey) as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await subtle().verify(
      { name: "Ed25519" },
      key,
      fromB64url(signature) as BufferSource,
      utf8(message) as BufferSource,
    );
  } catch {
    return false;
  }
}

async function sealKey(
  shared: ArrayBuffer,
  ephemeral: Uint8Array,
  recipient: Uint8Array,
): Promise<CryptoKey> {
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: concat(ephemeral, recipient) as BufferSource,
      info: utf8(SEAL_INFO) as BufferSource,
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Seal `plaintext` so only the holder of the X25519 private key behind
 * `publicKey` can open it. `deterministic` derives the ephemeral key and the
 * nonce from the plaintext and the recipient, so the same input seals to the
 * same value: a registry entry written by every deploy then stays unchanged
 * (no perpetual diff). It reveals only that two sealed values are equal.
 */
export async function seal(
  publicKey: string,
  plaintext: string,
  opts: { deterministic?: boolean } = {},
): Promise<string> {
  const recipient = fromB64url(publicKey);
  const pub = await subtle().importKey(
    "raw",
    recipient as BufferSource,
    { name: "X25519" },
    false,
    [],
  );
  let ephPrivate: CryptoKey;
  let ephRaw: Uint8Array;
  let iv: Uint8Array;
  if (opts.deterministic) {
    const material = concat(utf8(plaintext), recipient);
    const k = await importSeed(
      await sha256(concat(utf8("eph:"), material)),
      X25519_PKCS8_PREFIX,
      "X25519",
      ["deriveBits"],
    );
    ephPrivate = k.privateKey;
    ephRaw = fromB64url(k.publicKey);
    iv = (await sha256(concat(utf8("iv:"), material))).slice(0, 12);
  } else {
    const eph = (await subtle().generateKey({ name: "X25519" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    ephPrivate = eph.privateKey;
    ephRaw = new Uint8Array(await subtle().exportKey("raw", eph.publicKey));
    iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  }
  const shared = await subtle().deriveBits(
    { name: "X25519", public: pub },
    ephPrivate,
    256,
  );
  const key = await sealKey(shared, ephRaw, recipient);
  const ct = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      utf8(plaintext) as BufferSource,
    ),
  );
  return `v1.${b64url(ephRaw)}.${b64url(iv)}.${b64url(ct)}`;
}

/** Open a value `seal` produced; throws on anything else. */
export async function open(
  privateKey: CryptoKey,
  publicKey: string,
  sealed: string,
): Promise<string> {
  const [v, e, i, c] = sealed.split(".");
  if (v !== "v1" || !e || !i || !c) throw new Error("not a sealed value");
  const ephRaw = fromB64url(e);
  const eph = await subtle().importKey(
    "raw",
    ephRaw as BufferSource,
    { name: "X25519" },
    false,
    [],
  );
  const shared = await subtle().deriveBits(
    { name: "X25519", public: eph },
    privateKey,
    256,
  );
  const key = await sealKey(shared, ephRaw, fromB64url(publicKey));
  const pt = await subtle().decrypt(
    { name: "AES-GCM", iv: fromB64url(i) as BufferSource },
    key,
    fromB64url(c) as BufferSource,
  );
  return new TextDecoder().decode(pt);
}

/** A new client token: the prefix and 32 random bytes. */
