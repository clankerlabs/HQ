// AT REST every value of a connection is AES-GCM ciphertext under a key HKDF-derived from GATEWAY_CONNECT_KEY (32 bytes in
// hex; a credential file like the broker key), with a random IV and the (login, name) pair as associated data: a copied
// data volume holds nothing readable, and a row moved to another person does not decrypt.
import { isObject } from "@clankerlabs/common/core/values";
import type { Settings } from "../shared/env.ts";
import { base64url, randomBytes, unbase64, utf8 } from "../shared/encoding.ts";
import { type JsonObject, parseJson, string } from "../shared/json.ts";

const HKDF_INFO = "gateway-connect-v1";

/** An OAuth token pair, with the client id it was issued to. */
export interface OAuthTokens {
  readonly client_id: string;
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly expires_at?: number;
}
/** What a connection holds: a key the service minted for the person, or their OAuth tokens. */
export type Credential = OAuthTokens | { readonly key: string };

/** The key, or null when this server holds none (or not 32 bytes in hex). */
export async function connectKey(env: Settings): Promise<CryptoKey | null> {
  const hex = env.GATEWAY_CONNECT_KEY?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const secret = Uint8Array.from(hex.match(/../g) ?? [], (h) =>
    parseInt(h, 16),
  );
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: utf8(HKDF_INFO),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const boundTo = (login: string, name: string) => utf8(`${login}\n${name}`);

/** `v1.<iv>.<ciphertext>`: a value sealed for one person and one service. */
export async function sealValue(
  key: CryptoKey,
  login: string,
  name: string,
  value: object,
): Promise<string> {
  const iv = randomBytes(12);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: boundTo(login, name) },
    key,
    utf8(JSON.stringify(value)),
  );
  return `v1.${base64url(iv)}.${base64url(sealed)}`;
}

/** The value sealed for that person and service, or null (another key, another row, or nothing sealed). */
export async function openValue(
  key: CryptoKey,
  login: string,
  name: string,
  blob: string,
): Promise<JsonObject | null> {
  const [, iv, sealed] =
    /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(blob) ?? [];
  if (!iv || !sealed) return null;
  try {
    const value = parseJson(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: unbase64(iv),
            additionalData: boundTo(login, name),
          },
          key,
          unbase64(sealed),
        ),
      ),
    );
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The credential of a row, or null when it holds none that can be read. */
export async function openCredential(
  key: CryptoKey,
  { login, name, blob }: { login: string; name: string; blob: string },
): Promise<Credential | null> {
  const value = await openValue(key, login, name, blob);
  if (!value) return null;
  if (typeof value.key === "string" && value.key) return { key: value.key };
  const { access_token, refresh_token, expires_at } = value;
  if (typeof access_token !== "string" || !access_token) return null;
  return {
    client_id: string(value.client_id),
    access_token,
    ...(typeof refresh_token === "string" ? { refresh_token } : {}),
    ...(typeof expires_at === "number" ? { expires_at } : {}),
  };
}
