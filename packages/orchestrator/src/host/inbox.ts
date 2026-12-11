/**
 * The secret inbox: store a secret in a host's store from a phone, with no CLI
 * on the device and no secret in a workflow input.
 *
 * `open` makes a one-time key in the host's own store (`secretInboxSeed`, a
 * random seed) and prints only its PUBLIC half. The person seals the value to
 * that public key (`seal`: X25519, HKDF, AES-256-GCM, WebCrypto only, so it
 * also runs in a browser). The sealed text is ciphertext: it opens only with
 * the stored seed, so it is safe to put in a workflow input. `accept` opens it
 * with the stored seed, stores the value under NAME, and REPLACES the seed, so
 * the same ciphertext can never be accepted twice.
 *
 * The seed and the value are never printed, logged or put in an error.
 */
import { randomBytes } from "node:crypto";
import { ActionNeededError } from "../action-needed.js";
import { open, seal, seedFrom, sealingKeyFromSeed } from "../mail/crypto.js";
import { sharedMasker } from "../providers/secrets/mask.js";
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.js";
import type { HostSpec } from "../schema/host.js";
import {
  hostSecretNames,
  openState,
  optionalHostSecretNames,
  secretsProvider,
  secretsSet,
  type HostEngineDeps,
} from "./engine.js";
import { githubAppSecretNames } from "./github-app-purposes.js";

/** The stored name of the one-time key. */
export const INBOX_SEED = "secretInboxSeed";
/** The names `accept` stores a value under. */
const INBOX_NAME = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
/** The longest value an inbox takes, in bytes. */
const INBOX_MAX_BYTES = 64 * 1024;

type Deps = HostEngineDeps;

/**
 * The names `accept` may store: the ones this host's spec reads (required and
 * optional, `hostSecretNames` and `optionalHostSecretNames`, so a spec that
 * points a field at another stored name is followed) plus the id and key of
 * each GitHub App the release workflows read from the store
 * (`githubAppSecretNames`: `releaseAppId`, `replicatorAppPrivateKey`, ...).
 * Anything else is refused, so a mistyped or hostile NAME cannot overwrite an
 * unrelated stored secret. The inbox's own key is never in it.
 */
export function inboxAllowedNames(spec: HostSpec): string[] {
  return [
    ...new Set([
      ...hostSecretNames(spec),
      ...optionalHostSecretNames(spec),
      ...githubAppSecretNames(),
    ]),
  ]
    .filter((n) => n.toLowerCase() !== INBOX_SEED.toLowerCase())
    .sort((a, b) => a.localeCompare(b));
}

const freshSeed = () => randomBytes(32).toString("hex");

async function keypairOf(seed: string) {
  return sealingKeyFromSeed(await seedFrom(seed));
}

/**
 * `secrets inbox open --host <id>`: store a fresh one-time key (replacing any
 * earlier one) and return its public half, base64url.
 */
export async function inboxOpen(
  spec: HostSpec,
  deps: Deps,
): Promise<{ publicKey: string }> {
  const seed = freshSeed();
  sharedMasker.add([seed]);
  await secretsSet(spec, INBOX_SEED, seed, deps);
  return { publicKey: (await keypairOf(seed)).publicKey };
}

/**
 * `secrets inbox accept <NAME> --host <id>`: open `sealed` with the stored
 * key, store the value as NAME, burn the key. Returns the stored size in bytes.
 */
export async function inboxAccept(
  spec: HostSpec,
  name: string,
  sealed: string,
  deps: Deps,
): Promise<{ bytes: number }> {
  if (!INBOX_NAME.test(name))
    throw new ActionNeededError(
      "secrets inbox accept: NAME must start with a letter and hold only letters, digits and underscores (128 characters at most)",
    );
  if (name.toLowerCase() === INBOX_SEED.toLowerCase())
    throw new ActionNeededError(
      "secrets inbox accept: that name is the inbox's own and cannot be stored",
    );
  const allowed = inboxAllowedNames(spec);
  if (!allowed.includes(name))
    throw new ActionNeededError(
      `secrets inbox accept: ${name} is not a name host ${spec.id} reads. The inbox stores only: ${allowed.join(", ")}. (Names come from the host spec's secret references and the release Apps; any other secret is stored with \`secrets set\`.)`,
    );

  const { provider, value } = await readSealed(spec, "accept", sealed, deps);
  const bytes = Buffer.byteLength(value, "utf8");
  await provider.set!(name, value);
  deps.log(`secret ${name} set in ${provider.describe()}`);
  await burnInbox(provider);
  return { bytes };
}

/**
 * Open `sealed` with the host's stored one-time key and return the value and
 * the provider it came from. Does NOT burn the key: the caller burns it
 * (`burnInbox`) once it has used the value, so a failure before that leaves
 * the same ciphertext usable. `verb` names the caller in refusals.
 */
export async function readSealed(
  spec: HostSpec,
  verb: string,
  sealed: string,
  deps: Deps,
): Promise<{ provider: SecretsProvider; value: string }> {
  const text = sealed.trim();
  if (!text)
    throw new ActionNeededError(
      `secrets inbox ${verb}: read an empty sealed text from stdin`,
    );
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  if (!provider.set)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  let seed: string;
  try {
    seed = (await provider.resolve([INBOX_SEED]))[INBOX_SEED]!;
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    throw new ActionNeededError(
      `no inbox is open on host ${spec.id}: run \`secrets inbox open --host ${spec.id}\` first, seal the value to the public key it prints, then accept`,
    );
  }

  let value: string;
  try {
    const { privateKey, publicKey } = await keypairOf(seed);
    value = await open(privateKey, publicKey, text);
  } catch {
    // Nothing of the cause: a wrong key, a damaged text and a used one look alike.
    throw new ActionNeededError(
      "not sealed to this host's open inbox (run `secrets inbox open` again and seal to the new public key)",
    );
  }
  if (!value)
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed value is empty`,
    );
  if (Buffer.byteLength(value, "utf8") > INBOX_MAX_BYTES)
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed value is over ${INBOX_MAX_BYTES / 1024} KiB`,
    );
  sharedMasker.add([value]);
  return { provider, value };
}

/** Replace the one-time key. The provider has no delete: a fresh random seed kills the ciphertext. */
export async function burnInbox(provider: SecretsProvider): Promise<void> {
  const next = freshSeed();
  sharedMasker.add([next]);
  await provider.set!(INBOX_SEED, next);
}

/**
 * `secrets inbox seal --public-key <k>`: seal `value` to an inbox's public key.
 * No host and no store: it runs anywhere WebCrypto does.
 */
export async function inboxSeal(
  publicKey: string,
  value: string,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey))
    throw new ActionNeededError(
      "secrets inbox seal: --public-key is not an inbox public key (43 characters of base64url)",
    );
  if (!value)
    throw new ActionNeededError(
      "secrets inbox seal: read an empty value from stdin",
    );
  if (Buffer.byteLength(value, "utf8") > INBOX_MAX_BYTES)
    throw new ActionNeededError(
      `secrets inbox seal: the value is over ${INBOX_MAX_BYTES / 1024} KiB`,
    );
  return seal(publicKey, value);
}
