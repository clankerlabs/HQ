/**
 * The secret inbox: store secrets in a host's store from a phone, with no CLI on the device and no secret
 * in a chat or a workflow input. ONE flow:
 *
 * 1. `open` makes a one-time key in the host's own store (`secretInboxSeed`, a random seed) and prints a
 *    link to the seal page: the key's PUBLIC half and the names to fill in.
 * 2. The person opens the link, types each value and taps Seal: the page seals the values in the browser
 *    (X25519, HKDF, AES-256-GCM, WebCrypto only) and shows the sealed text. They copy it and paste it to
 *    their agent. The sealed text is not a secret: only the stored key opens it.
 * 3. `accept` reads that text, opens it with the key, stores every value (all or none) and REPLACES the
 *    seed, so the same text can never be accepted twice.
 *
 * The seed and the values are never printed, logged or put in an error.
 */
import { randomBytes } from "node:crypto";
import { ActionNeededError } from "../action-needed.js";
import { open, seedFrom, sealingKeyFromSeed } from "../mail/crypto.js";
import { sharedMasker } from "../providers/secrets/mask.js";
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.js";
import type { HostSpec } from "../schema/host.js";
import {
  hostSecretNames,
  openState,
  storableOptionalSecretNames,
  secretsProvider,
  secretsSet,
  type HostEngineDeps,
} from "./engine.js";
import { githubAppSecretNames } from "./github-app-purposes.js";
import { inboxKey } from "./inbox.machine.js";
import { phase } from "./phase.js";

/** The stored name of the one-time key. */
export const INBOX_SEED = "secretInboxSeed";
/** The names `accept` stores a value under. */
const INBOX_NAME = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
/**
 * What a release workflow reads from the store that is no GitHub App and no host secret: the token of a
 * package's FIRST publish to the registry (`npm.yml`; after it the package trusts the workflow and the
 * stored token is not read again).
 */
const PUBLISH_SECRET_NAMES = ["npmToken"];
/** The static page that seals values in the browser: the project's own site, never a host, and it makes no request. */
export const SEAL_PAGE_DEFAULT = "https://hqrepo.com/seal/";

/**
 * The first line of what the seal page seals: the rest is one JSON object, name to value (a format mark, so
 * text sealed for anything else is never stored as secrets).
 */
export const INBOX_BATCH_MARK = "hq-inbox-batch-v1\n";

/** A page a link may open: https, with no query and no fragment (the link's own fragment carries the rest). */
export function assertHttpsPage(page: string, what: string): void {
  if (!/^https:\/\/[^\s#?]+$/.test(page))
    throw new ActionNeededError(
      `${what} must be an https address without a query or fragment`,
    );
}

/**
 * The link that opens the seal page ready to use: the inbox's PUBLIC key and the names to fill in, in the
 * fragment, which a browser never sends anywhere. A phone needs only to tap it.
 */
export function sealLink(
  page: string,
  publicKey: string,
  names: readonly string[],
): string {
  assertHttpsPage(page, "the seal page");
  const frag = new URLSearchParams({ k: publicKey, n: names.join(",") });
  return `${page}#${frag.toString().replace(/%2C/g, ",")}`;
}

/** The longest value an inbox takes, in bytes. */
const INBOX_MAX_BYTES = 64 * 1024;

type Deps = HostEngineDeps;

/**
 * The names `accept` may store: the ones this host's spec reads (required and
 * optional, `hostSecretNames` and `storableOptionalSecretNames`, so a spec that
 * points a field at another stored name is followed; the values the engine alone writes, the broker
 * secret's previous key, are not names a person pastes) plus the id and key of
 * each GitHub App the release workflows read from the store
 * (`githubAppSecretNames`: `releaseAppId`, `replicatorAppPrivateKey`, ...) plus the registry token of a
 * package's first publish (`npmToken`).
 * Anything else is refused, so a mistyped or hostile NAME cannot overwrite an
 * unrelated stored secret. The inbox's own key is never in it.
 */
export function inboxAllowedNames(spec: HostSpec): string[] {
  return [
    ...new Set([
      ...hostSecretNames(spec),
      ...storableOptionalSecretNames(spec),
      ...githubAppSecretNames(),
      ...PUBLISH_SECRET_NAMES,
    ]),
  ]
    .filter((n) => n.toLowerCase() !== INBOX_SEED.toLowerCase())
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Refuse a NAME the inbox does not store: not an identifier, the inbox's own key, or a name this host does
 * not read. `open` checks the names a link is made for and `accept` the names it stores, with this one rule.
 */
function assertInboxName(spec: HostSpec, name: string, verb: string): void {
  if (!INBOX_NAME.test(name))
    throw new ActionNeededError(
      `secrets inbox ${verb}: NAME must start with a letter and hold only letters, digits and underscores (128 characters at most)`,
    );
  if (name.toLowerCase() === INBOX_SEED.toLowerCase())
    throw new ActionNeededError(
      `secrets inbox ${verb}: that name is the inbox's own and cannot be stored`,
    );
  const allowed = inboxAllowedNames(spec);
  if (!allowed.includes(name))
    throw new ActionNeededError(
      `secrets inbox ${verb}: ${name} is not a name host ${spec.id} reads. The inbox stores only: ${allowed.join(", ")}. (Names come from the host spec's secret references and the release Apps; any other secret is stored with \`secrets set\`.)`,
    );
}

const freshSeed = () => randomBytes(32).toString("hex");

async function keypairOf(seed: string) {
  return sealingKeyFromSeed(await seedFrom(seed));
}

/**
 * Store a fresh one-time key (replacing any earlier one) and return its public half, base64url. The seal
 * page's other user, the sign-in App's one-time code, opens the inbox this way, with no names.
 */
export async function openInbox(
  spec: HostSpec,
  deps: Deps,
): Promise<{ publicKey: string }> {
  // The key's life is the machine's (`inbox.machine.ts`): a link replaces any earlier key.
  phase(inboxKey).fire("make_key");
  const seed = freshSeed();
  sharedMasker.add([seed]);
  await secretsSet(spec, INBOX_SEED, seed, deps, "secrets inbox open");
  return { publicKey: (await keypairOf(seed)).publicKey };
}

/**
 * `secrets inbox open --host <id>`: open the inbox for the secrets in `names`, the ones the link asks for.
 * A name the inbox does not store is refused here, before a key is stored.
 */
export async function inboxOpen(
  spec: HostSpec,
  deps: Deps,
  names: readonly string[],
): Promise<{ publicKey: string }> {
  if (!names.length)
    throw new ActionNeededError(
      "secrets inbox open: no names to ask for (give --name <NAME>[,<NAME>…], or --missing)",
    );
  for (const n of names) assertInboxName(spec, n, "open");
  return openInbox(spec, deps);
}

/** The host's store and the one-time seed in it; the seed is undefined when no inbox is open. */
async function readSeed(
  spec: HostSpec,
  deps: Deps,
): Promise<{ provider: SecretsProvider; seed: string | undefined }> {
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  if (!provider.set)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  try {
    return {
      provider,
      seed: (await provider.resolve([INBOX_SEED]))[INBOX_SEED],
    };
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    return { provider, seed: undefined };
  }
}

/**
 * `secrets inbox accept --host <id>`: the sealed text the seal page showed, on standard input. Open it with
 * the stored key, check EVERY name before storing anything (one bad name stores nothing and keeps the key),
 * store the values, burn the key once.
 */
export async function inboxAccept(
  spec: HostSpec,
  sealed: string,
  deps: Deps,
): Promise<{ name: string; bytes: number }[]> {
  const { provider, value, burn } = await readSealed(
    spec,
    "accept",
    sealed,
    deps,
  );
  let parsed: unknown;
  try {
    parsed = value.startsWith(INBOX_BATCH_MARK)
      ? JSON.parse(value.slice(INBOX_BATCH_MARK.length))
      : undefined;
  } catch {
    parsed = undefined;
  }
  const entries =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.entries(parsed as Record<string, unknown>)
      : [];
  if (
    !entries.length ||
    !entries.every(([, v]) => typeof v === "string" && v.length > 0)
  )
    // Never the content: it is the secrets themselves.
    throw new ActionNeededError(
      "secrets inbox accept: the sealed text does not hold named values: open the inbox again and seal from the new link",
    );
  for (const [name] of entries) assertInboxName(spec, name, "accept");
  sharedMasker.add(entries.map(([, v]) => v as string));
  const stored: { name: string; bytes: number }[] = [];
  for (const [name, v] of entries) {
    await provider.set!(name, v as string, "secrets inbox accept");
    deps.log(`secret ${name} set in ${provider.describe()}`);
    stored.push({ name, bytes: Buffer.byteLength(v as string, "utf8") });
  }
  await burn("secrets inbox accept");
  return stored;
}

/** A sealed text opened with the host's one-time key: the value, the store it came from, and the one way to spend the key. */
export interface SealedText {
  provider: SecretsProvider;
  value: string;
  /**
   * Replace the one-time key, once the value was used: the text can never be opened again. Refused
   * (`inbox_key`) a second time. Not called, the key is kept, so a failure before it leaves the same
   * text usable.
   */
  burn(source?: string): Promise<void>;
}

/**
 * Open `sealed` with the host's stored one-time key and return the value and
 * the provider it came from. Does NOT burn the key: the caller burns it
 * (`burn`) once it has used the value, so a failure before that leaves
 * the same ciphertext usable. `verb` names the caller in refusals.
 */
export async function readSealed(
  spec: HostSpec,
  verb: string,
  sealed: string,
  deps: Deps,
): Promise<SealedText> {
  const text = sealed.trim();
  if (!text)
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed text is empty`,
    );
  // The key's life is the machine's (`inbox.machine.ts`).
  const key = phase(inboxKey);
  const { provider, seed } = await readSeed(spec, deps);
  if (seed === undefined) {
    key.fire("observe_none");
    throw new ActionNeededError(
      `no inbox is open on host ${spec.id}: run \`secrets inbox open --host ${spec.id}\` first and use the link it prints`,
    );
  }
  key.fire("observe_key");

  let value: string;
  try {
    const { privateKey, publicKey } = await keypairOf(seed);
    value = await open(privateKey, publicKey, text);
  } catch {
    // Nothing of the cause: a wrong key, a damaged text and a used one look alike.
    key.fire("refuse");
    throw new ActionNeededError(
      "not sealed to this host's open inbox (run `secrets inbox open` again and use the new link)",
    );
  }
  key.fire("unseal");
  if (!value) {
    key.fire("refuse");
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed value is empty`,
    );
  }
  if (Buffer.byteLength(value, "utf8") > INBOX_MAX_BYTES) {
    key.fire("refuse");
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed value is over ${INBOX_MAX_BYTES / 1024} KiB`,
    );
  }
  sharedMasker.add([value]);
  return {
    provider,
    value,
    async burn(source) {
      // The provider has no delete: a fresh random seed kills the ciphertext.
      key.fire("burn");
      const next = freshSeed();
      sharedMasker.add([next]);
      await provider.set!(INBOX_SEED, next, source);
    },
  };
}
