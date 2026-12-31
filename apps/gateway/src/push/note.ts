// One note to one device: encrypted for it alone (RFC 8291, `aes128gcm`) and signed with this gateway's key (RFC 8292), so
// the push service of the browser's maker carries it and cannot read it. The body is also valid "declarative" web push
// (`web_push: 8030`), which iOS shows even when it has put the app's worker away.
import { messageOf } from "@clankerlabs/common/core/values";
import {
  base64url,
  concat,
  randomBytes,
  unbase64,
  utf8,
} from "../shared/encoding.ts";
import type { Device } from "./device.ts";

export interface Note {
  readonly title: string;
  readonly body: string;
  /** Where it leads, inside the app. */
  readonly path: string;
  /** A later note with the same tag takes its place. */
  readonly tag: string;
}

/** The key pair this gateway signs its notes with. */
export interface SigningKey {
  readonly publicKey: string;
  readonly jwk: JsonWebKey;
}
export type Send = (url: string, init: RequestInit) => Promise<Response>;

/** How long a push service keeps a note for a device that is away, and how long the signature on it holds. */
const TTL_S = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
const RECORD_SIZE = 4096;
/** A declarative note must fit one record with its padding and tag; every field is cut well under this. */
const FIELD_MAX = 300;

const ECDH = { name: "ECDH", namedCurve: "P-256" };
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };

export async function newSigningKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(ECDSA, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    publicKey: base64url(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    ),
    jwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
  };
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  secret: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      key,
      bytes * 8,
    ),
  );
}

/** `text` encrypted for one device: the whole `aes128gcm` body (RFC 8188 header, one record). */
async function encrypt(
  text: string,
  { p256dh, auth }: Device,
): Promise<Uint8Array<ArrayBuffer>> {
  const theirs = unbase64(p256dh);
  const pair = (await crypto.subtle.generateKey(ECDH, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const ours = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const theirKey = await crypto.subtle.importKey(
    "raw",
    theirs,
    ECDH,
    false,
    [],
  );
  // workerd's own types call the standard `public` member `$public`; the runtime takes the standard one.
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "ECDH",
        public: theirKey,
      } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      pair.privateKey,
      256,
    ),
  );
  const secret = await hkdf(
    unbase64(auth),
    shared,
    concat(utf8("WebPush: info\0"), theirs, ours),
    32,
  );
  const salt = randomBytes(16);
  const contentKey = await hkdf(
    salt,
    secret,
    utf8("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdf(salt, secret, utf8("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey(
    "raw",
    contentKey,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  // 0x02 ends the last record.
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      concat(utf8(text), Uint8Array.of(2)),
    ),
  );
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, RECORD_SIZE);
  return concat(salt, size, Uint8Array.of(ours.length), ours, sealed);
}

/** The `authorization` header of one note: this gateway's word that it sent it, for that push service, for 12 hours. */
async function vapid(
  { endpoint, app }: Device,
  { publicKey, jwk }: SigningKey,
): Promise<string> {
  const part = (value: object) => base64url(utf8(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + TTL_S, sub: app })}`;
  const key = await crypto.subtle.importKey("jwk", jwk, ECDSA, false, ["sign"]);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    utf8(unsigned),
  );
  return `vapid t=${unsigned}.${base64url(signature)}, k=${publicKey}`;
}

const cut = (text: string): string =>
  text.length > FIELD_MAX ? `${text.slice(0, FIELD_MAX - 1)}…` : text;

const bodyOf = ({ title, body, path, tag }: Note, app: string): string =>
  JSON.stringify({
    web_push: 8030,
    notification: {
      title: cut(title),
      body: cut(body),
      navigate: `${app}${path}`,
      tag: cut(tag),
    },
  });

/** Hands a note for a device to its push service. The status it answered, or 0 when it did not. */
export async function deliver(
  device: Device,
  note: Note,
  key: SigningKey,
  send: Send,
): Promise<number> {
  try {
    const response = await send(device.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: {
        authorization: await vapid(device, key),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_S),
        urgency: "high",
      },
      body: await encrypt(bodyOf(note, device.app), device),
    });
    await response.body?.cancel();
    return response.status;
  } catch (e) {
    console.warn("[push] a note was not delivered:", messageOf(e));
    return 0;
  }
}
