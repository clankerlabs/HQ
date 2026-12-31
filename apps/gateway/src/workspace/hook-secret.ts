// The secret in a hook's address: `<128 random bits>.<a MAC of the hook's id and those bits>`, the MAC under a subkey of
// GATEWAY_BROKER_SECRET. The Worker checks it before it names any object, so an address a stranger made up opens nothing.
import type { Settings } from "../shared/env.ts";
import { hex, hmacHex, randomBytes, sameHex } from "../shared/encoding.ts";
import { verifyWithAny } from "../shared/keys.ts";

/** `<workspace>~h<16 hex>`: the public address has no `/w/<workspace>` to route by, so the id carries it. */
export const HOOK_ID_RE =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})~(h[0-9a-f]{16})$/;
const HOOK_SECRET_RE = /^([0-9a-f]{32})\.([0-9a-f]{64})$/;

/** The hooks' own subkey: no other token made of the same secret is one of theirs. */
const macOf = async (
  secret: string,
  id: string,
  random: string,
): Promise<string> =>
  hmacHex(
    await hmacHex(secret, "gateway-incoming-hooks-v1"),
    `hook-secret-v1\n${id}\n${random}`,
  );

export const newHookId = (workspace: string): string =>
  `${workspace}~h${hex(randomBytes(8))}`;

/** A new secret for a hook's id. Throws without GATEWAY_BROKER_SECRET. */
export async function mintHookSecret(
  env: Settings,
  id: string,
): Promise<string> {
  const secret = env.GATEWAY_BROKER_SECRET;
  if (!secret)
    throw new Error(
      "this gateway holds no GATEWAY_BROKER_SECRET to sign a hook's address with",
    );
  const random = hex(randomBytes(16));
  return `${random}.${await macOf(secret, id, random)}`;
}

/** Is this a secret this server made for the id (under the secret or, during a rotation, the previous one)? */
export async function hookMacOk(
  env: Settings,
  id: string,
  secret: string,
): Promise<boolean> {
  const [, random, mac] = HOOK_SECRET_RE.exec(secret) ?? [];
  if (!random || !mac) return false;
  return (
    (await verifyWithAny(
      env,
      async (key) => sameHex(await macOf(key, id, random), mac),
      "hook",
    )) !== null
  );
}
