import type { webcrypto } from "node:crypto";
import {
  bytesToHex,
  sealingKeyFromSeed,
  seedFrom,
  signingKeyFromSeed,
} from "../crypto.js";
import type { MailEnv } from "./types.js";

type CryptoKey = webcrypto.CryptoKey;

export interface ServiceKeys {
  signing: { privateKey: CryptoKey; publicKey: string };
  sealing: { privateKey: CryptoKey; publicKey: string };
  /** HMAC key for hashing client addresses; never the raw address in storage. */
  ipKey: CryptoKey;
  /** HMAC key for the unsubscribe links of a list (a keyed MAC over the subscriber id). */
  listKey: CryptoKey;
}

const IP_KEY_INFO = "orchestrator-mail-ip-v1";
const LIST_KEY_INFO = "orchestrator-mail-list-v1";

/**
 * The service's keys, derived from its two seeds once per isolate (the cache is
 * keyed by the seeds, so a rotated secret takes effect on the next isolate).
 */
export class KeyRing {
  private cache = new Map<string, Promise<ServiceKeys>>();

  of(env: MailEnv): Promise<ServiceKeys> {
    if (!env.MAIL_SIGNING_SEED || !env.MAIL_SEALING_SEED)
      return Promise.reject(new Error("the service's seeds are not set"));
    const id = `${env.MAIL_SIGNING_SEED}\u0000${env.MAIL_SEALING_SEED}`;
    let keys = this.cache.get(id);
    if (!keys) {
      keys = derive(env.MAIL_SIGNING_SEED, env.MAIL_SEALING_SEED);
      keys.catch(() => this.cache.delete(id));
      this.cache.clear();
      this.cache.set(id, keys);
    }
    return keys;
  }
}

async function derive(
  signingSeed: string,
  sealingSeed: string,
): Promise<ServiceKeys> {
  const signSeed = await seedFrom(signingSeed);
  const sealSeed = await seedFrom(sealingSeed);
  const subtle = globalThis.crypto.subtle;
  const ipRaw = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${IP_KEY_INFO}:${bytesToHex(signSeed)}`),
  );
  const ipKey = await subtle.importKey(
    "raw",
    ipRaw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const listRaw = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${LIST_KEY_INFO}:${bytesToHex(signSeed)}`),
  );
  const listKey = await subtle.importKey(
    "raw",
    listRaw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return {
    signing: await signingKeyFromSeed(signSeed),
    sealing: await sealingKeyFromSeed(sealSeed),
    ipKey,
    listKey,
  };
}

/** The keyed MAC (hex) of a list link: binds a link to one client, list and subscriber. */
export async function listMac(
  keys: ServiceKeys,
  purpose: string,
  parts: string[],
): Promise<string> {
  const mac = await globalThis.crypto.subtle.sign(
    "HMAC",
    keys.listKey,
    new TextEncoder().encode([purpose, ...parts].join("\u0000")),
  );
  return bytesToHex(new Uint8Array(mac));
}

/** A client-scoped, keyed hash of an address: the same IP at two clients hashes differently. */
export async function hashIp(
  keys: ServiceKeys,
  clientId: string,
  ip: string,
): Promise<string> {
  const mac = await globalThis.crypto.subtle.sign(
    "HMAC",
    keys.ipKey,
    new TextEncoder().encode(`${clientId}\u0000${ip}`),
  );
  return bytesToHex(new Uint8Array(mac)).slice(0, 32);
}
