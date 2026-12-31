import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { StateObjects } from "../providers/state/objects.ts";

/**
 * The stored secret values, beside the state and in the owner's own home: one object per stage,
 * `secret/<app>/<stage>`, sealed with that stage's own key, `passphrase/<app>/<stage>`. The same key
 * is the passphrase the stage's state is encrypted with, so one object opens both. `_fallback` is
 * the app-wide stage every other one falls back to (`secrets set --all-stages`).
 *
 * The seal is AES-256-GCM over a JSON object of names to values: a 12-byte nonce, the ciphertext, the
 * 16-byte tag. `.github/scripts/read-orchestrator-secret.mjs` opens the same object before the engine
 * is on a runner, so the two change together.
 */
export const FALLBACK_STAGE = "_fallback";
const NONCE = 12;
const TAG = 16;

export interface SecretStore {
  /** The stage's own passphrase; made and stored on first use. */
  passphrase(stage: string): Promise<string>;
  read(stage: string): Promise<Record<string, string>>;
  write(stage: string, values: Record<string, string>): Promise<void>;
}

function seal(key: Buffer, values: Record<string, string>): Buffer {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

function open(key: Buffer, sealed: Buffer): Record<string, string> {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    sealed.subarray(0, NONCE),
  );
  decipher.setAuthTag(sealed.subarray(-TAG));
  return JSON.parse(
    Buffer.concat([
      decipher.update(sealed.subarray(NONCE, -TAG)),
      decipher.final(),
    ]).toString("utf8"),
  ) as Record<string, string>;
}

export function secretStore(app: string, objects: StateObjects): SecretStore {
  const held = new Map<string, string>();
  const passphrase = async (stage: string): Promise<string> => {
    const known = held.get(stage);
    if (known) return known;
    const key = `passphrase/${app}/${stage}`;
    let text = (await objects.get(key))?.toString("utf8").trim();
    if (!text) {
      text = randomBytes(32).toString("base64");
      await objects.put(key, Buffer.from(text));
    }
    held.set(stage, text);
    return text;
  };
  const keyOf = async (stage: string): Promise<Buffer> => {
    const key = Buffer.from(await passphrase(stage), "base64");
    if (key.length !== 32)
      throw new Error(
        `passphrase/${app}/${stage} in ${objects.where} is not a 32-byte key`,
      );
    return key;
  };
  return {
    passphrase,
    async read(stage) {
      const sealed = await objects.get(`secret/${app}/${stage}`);
      if (!sealed) return {};
      const key = await keyOf(stage);
      try {
        return open(key, sealed);
      } catch {
        throw new Error(
          `the stored values of ${app}/${stage} in ${objects.where} do not open with passphrase/${app}/${stage}`,
        );
      }
    },
    async write(stage, values) {
      await objects.put(
        `secret/${app}/${stage}`,
        seal(await keyOf(stage), values),
      );
    },
  };
}
