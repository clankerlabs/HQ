/**
 * The secret inbox: store secrets in a host's store from a phone, with no CLI on the device and no secret
 * in a chat or a workflow input. ONE flow:
 *
 * 1. `open` makes a one-time key in the host's own store (`secretInboxSeed`, a random seed) and prints a
 *    link to the seal page: the key's PUBLIC half, its fingerprint and the names to fill in. The key's
 *    binding (`secretInboxBinding`: the public key, what the inbox was opened for and when) is stored
 *    beside the seed.
 * 2. The person opens the link, compares the fingerprint the page shows with the one printed here, types
 *    each value and taps Seal: the page seals the values in the browser (X25519, HKDF, AES-256-GCM,
 *    WebCrypto only) and shows the sealed text. They copy it and paste it to their own agent or workflow
 *    only: the sealed text opens for whoever holds the key in the link, so a link that did not come from
 *    this run (and the key in it) is the attacker's, and what was sealed to it is theirs to read.
 * 3. `accept` reads that text, opens it with the key, refuses it unless it fits the binding (the names
 *    the link asked for, or the one purpose it was made for, and not older than an hour), refuses to
 *    overwrite a stored value unless told to, stores every value (all or none) and REPLACES the seed,
 *    so the same text can never be accepted twice.
 *
 * The seed and the values are never printed, logged or put in an error.
 */
import { randomBytes } from "node:crypto";
import { isObject } from "@clankerlabs/common/core/values";
import { sha256 } from "../shared/values.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import { open, seedFrom, sealingKeyFromSeed } from "../mail/crypto.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.ts";
import { CHECK_CACHE_KEY } from "../schema/check-cache.ts";
import type { HostSpec } from "../schema/host.ts";
import {
  hostSecretNames,
  storableOptionalSecretNames,
  secretsProvider,
} from "./secrets.ts";
import { openState } from "./state.ts";
import { secretsSet } from "./stored-secrets.ts";
import type { HostEngineDeps } from "./deps.ts";
import { githubAppSecretNames } from "./github-app-purposes.ts";
import { inboxKeyLifecycle } from "./inbox-lifecycle.ts";
import { phase } from "./phase.ts";

/** The stored name of the one-time key. */
export const INBOX_SEED = "secretInboxSeed";
/** The stored name of what the one-time key was opened for (`InboxBinding`); never a name `accept` stores. */
export const INBOX_BINDING = "secretInboxBinding";
const RESERVED_NAMES = [INBOX_SEED, INBOX_BINDING].map((n) => n.toLowerCase());
/** How long an open inbox takes text: a link older than this is refused and opened again. */
export const INBOX_MAX_AGE_MS = 60 * 60 * 1000;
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

/**
 * The short fingerprint of an inbox public key, for a person to compare on two screens: the key is the
 * 43-character base64url text of the 32 raw X25519 bytes (`sealingKeyFromSeed`'s `publicKey`, the JWK `x`).
 * The fingerprint is the FIRST 10 BYTES of sha256 over those 32 raw bytes (not over the text), as five
 * groups of four lowercase hex digits joined by `-`: the key of bytes 0x00..0x1f is
 * `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8` and its fingerprint is `630d-cd29-66c4-3366-9112`.
 * The seal and App pages carry the same definition (`apps/hqrepo/public/{seal,app}/index.html`) and
 * `tests/seal-page.test.ts` pins the pages and this function equal on that vector.
 */
export function inboxKeyFingerprint(publicKey: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey))
    throw new Error("an inbox public key is 43 base64url characters");
  const raw = Buffer.from(publicKey, "base64url");
  if (raw.length !== 32) throw new Error("an inbox public key is 32 bytes");
  const hex = sha256(raw).slice(0, 20);
  return hex.match(/.{4}/g)!.join("-");
}

/**
 * The line every verb prints next to an inbox key or a link (and a run summary repeats): the page shows the
 * same five groups, and the person ticks that they match before it seals anything.
 */
export function inboxFingerprintLine(publicKey: string): string {
  return `inbox key fingerprint: ${inboxKeyFingerprint(publicKey)}`;
}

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
 * package's first publish (`npmToken`), plus the key of a check cache (`checkCacheToken`), which is stored
 * before the block that reads it is added: with the block and no key a converge stops.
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
      CHECK_CACHE_KEY,
    ]),
  ]
    .filter((n) => !RESERVED_NAMES.includes(n.toLowerCase()))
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
  if (RESERVED_NAMES.includes(name.toLowerCase()))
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
 * What an inbox was opened for: the secret names its link asks for, or the ONE purpose of an App's
 * one-time code (`app:<purpose>:<owner/name>`, `app:signin:<host>`), with the account the App must belong
 * to when that is known. A sealed text that does not fit it is refused.
 */
export type InboxScope =
  | { kind: "names"; names: readonly string[] }
  | {
      kind: "purpose";
      purpose: string;
      account?: string | undefined;
    };

/** What an `accept` expects of the inbox it reads: names, or one named purpose. */
export type InboxWant =
  | { kind: "names" }
  | { kind: "purpose"; purpose: string };

/** The stored record of an open inbox (`secretInboxBinding`): no secret in it. */
type InboxBinding = {
  /** The public half of the stored seed's key: the record belongs to that key and no other. */
  publicKey: string;
  /** When the inbox was opened (ISO 8601). */
  createdAt: string;
} & InboxScope;

function readBinding(text: string | undefined): InboxBinding | undefined {
  if (!text) return undefined;
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (typeof v.publicKey !== "string" || typeof v.createdAt !== "string")
      return undefined;
    const base = { publicKey: v.publicKey, createdAt: v.createdAt };
    if (
      v.kind === "names" &&
      Array.isArray(v.names) &&
      v.names.every((n) => typeof n === "string")
    )
      return { ...base, kind: "names", names: v.names as string[] };
    if (v.kind === "purpose" && typeof v.purpose === "string")
      return {
        ...base,
        kind: "purpose",
        purpose: v.purpose,
        ...(typeof v.account === "string" ? { account: v.account } : {}),
      };
  } catch {
    /* not a record */
  }
  return undefined;
}

/**
 * Store a fresh one-time key (replacing any earlier one) bound to what it is opened for, and return its
 * public half, base64url, and its fingerprint (`inboxKeyFingerprint`). The seal page's other user, the
 * GitHub App's one-time code, opens the inbox this way, for one purpose.
 */
export async function openInbox(
  spec: HostSpec,
  deps: Deps,
  scope: InboxScope,
): Promise<{ publicKey: string; fingerprint: string }> {
  // The key's life is the lifecycle's (`inbox-lifecycle.ts`): a link replaces any earlier key.
  phase(inboxKeyLifecycle).fire("make_key");
  const seed = freshSeed();
  sharedMasker.add([seed]);
  const { publicKey } = await keypairOf(seed);
  await secretsSet(spec, INBOX_SEED, seed, deps, "secrets inbox open");
  const binding: InboxBinding = {
    publicKey,
    createdAt: deps.now().toISOString(),
    ...scope,
  };
  await secretsSet(
    spec,
    INBOX_BINDING,
    JSON.stringify(binding),
    deps,
    "secrets inbox open",
  );
  return { publicKey, fingerprint: inboxKeyFingerprint(publicKey) };
}

/**
 * `secrets inbox open --host <id>`: open the inbox for the secrets in `names`, the ones the link asks for.
 * A name the inbox does not store is refused here, before a key is stored. The fingerprint of the key is
 * said at once, so it is printed beside the link whichever verb or workflow opened it.
 */
export async function inboxOpen(
  spec: HostSpec,
  deps: Deps,
  names: readonly string[],
): Promise<{ publicKey: string; fingerprint: string }> {
  if (!names.length)
    throw new ActionNeededError(
      "secrets inbox open: no names to ask for (give --name <NAME>[,<NAME>…], or --missing)",
    );
  for (const n of names) assertInboxName(spec, n, "open");
  const opened = await openInbox(spec, deps, {
    kind: "names",
    names: [...new Set(names)],
  });
  deps.log(inboxFingerprintLine(opened.publicKey));
  return opened;
}

/** The host's store and the one-time seed and binding in it; the seed is undefined when no inbox is open. */
async function readSeed(
  spec: HostSpec,
  deps: Deps,
): Promise<{
  provider: SecretsProvider;
  seed: string | undefined;
  binding: string | undefined;
}> {
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  if (!provider.set)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  let held: Record<string, string> = {};
  try {
    held = await provider.resolve([INBOX_SEED]);
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    return { provider, seed: undefined, binding: undefined };
  }
  let binding: string | undefined;
  try {
    binding = (await provider.resolve([INBOX_BINDING]))[INBOX_BINDING];
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
  }
  return { provider, seed: held[INBOX_SEED], binding };
}

/** What `accept` does besides the defaults. */
export interface InboxAcceptOptions {
  /** Store a name that already holds a value. Absent: the sealed text is refused and nothing is stored. */
  overwrite?: boolean | undefined;
}

/**
 * `secrets inbox accept --host <id>`: the sealed text the seal page showed, on standard input. Open it with
 * the stored key, check EVERY name before storing anything (one bad name stores nothing and keeps the key):
 * each must be a name the host reads AND one the link asked for, and none may already hold a value unless
 * `overwrite` says so. Then store the values and burn the key once.
 */
export async function inboxAccept(
  spec: HostSpec,
  sealed: string,
  deps: Deps,
  opts: InboxAcceptOptions = {},
): Promise<{ name: string; bytes: number }[]> {
  const { provider, value, binding, burn, refuse } = await readSealed(
    spec,
    "accept",
    sealed,
    deps,
    { kind: "names" },
  );
  let parsed: unknown;
  try {
    parsed = value.startsWith(INBOX_BATCH_MARK)
      ? JSON.parse(value.slice(INBOX_BATCH_MARK.length))
      : undefined;
  } catch {
    parsed = undefined;
  }
  const entries = isObject(parsed) ? Object.entries(parsed) : [];
  if (
    !entries.length ||
    !entries.every(([, v]) => typeof v === "string" && v.length > 0)
  )
    // Never the content: it is the secrets themselves.
    return refuse(
      "secrets inbox accept: the sealed text does not hold named values: open the inbox again and seal from the new link",
    );
  for (const [name] of entries) assertInboxName(spec, name, "accept");
  const asked = binding.kind === "names" ? binding.names : [];
  const extra = entries.map(([n]) => n).filter((n) => !asked.includes(n));
  if (extra.length)
    return refuse(
      `secrets inbox accept: the sealed text holds ${extra.join(", ")}, which the link did not ask for (it asked for: ${asked.join(", ")}): nothing was stored. If the link did not come from this run, treat what was typed as exposed and rotate it; otherwise open the inbox again for the names you mean`,
    );
  if (!opts.overwrite) {
    const held = new Set(await provider.list());
    const there = entries.map(([n]) => n).filter((n) => held.has(n));
    if (there.length)
      return refuse(
        `secrets inbox accept: ${there.join(", ")} already ${there.length === 1 ? "holds" : "hold"} a value on host ${spec.id}: nothing was stored and the key is kept. To replace ${there.length === 1 ? "it" : "them"} on purpose, run \`secrets inbox accept\` again with --overwrite and the same text`,
      );
  }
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
  /** What the inbox was opened for: it fits `want`, and is not older than an hour. */
  binding: InboxBinding;
  /**
   * Refuse the value for a reason of the caller's: the key is kept (a refusal here stores nothing, so the
   * same text can be tried again once what was wrong is fixed). Never returns.
   */
  refuse(message: string): never;
  /**
   * Replace the one-time key, once the value was used: the text can never be opened again. Refused
   * (`inbox_key`) a second time. Not called, the key is kept, so a failure before it leaves the same
   * text usable.
   */
  burn(source?: string): Promise<void>;
}

/**
 * The refusal for a text that does not open with the host's key. It says what to do when the link was not
 * this run's: a seal or App link carries the key it seals to, so a link from anyone else is a key the
 * sender holds, and what was typed on its page is theirs to read.
 */
const NOT_SEALED_TO_THIS_INBOX =
  "not sealed to this host's open inbox (run `secrets inbox open` again and use the new link). If the link did not come from this run, treat what you typed on its page as exposed and rotate it";

/**
 * Open `sealed` with the host's stored one-time key and return the value and
 * the provider it came from. Does NOT burn the key: the caller burns it
 * (`burn`) once it has used the value, so a failure before that leaves
 * the same ciphertext usable. `verb` names the caller in refusals. `want` is what the caller reads
 * the inbox for: a text is refused when the inbox was opened for another thing (a purpose of
 * another App, or secret names when a code was expected), has no record of what it was opened
 * for, or was opened more than an hour ago.
 */
export async function readSealed(
  spec: HostSpec,
  verb: string,
  sealed: string,
  deps: Deps,
  want: InboxWant,
): Promise<SealedText> {
  const text = sealed.trim();
  if (!text)
    throw new ActionNeededError(
      `secrets inbox ${verb}: the sealed text is empty`,
    );
  // The key's life is the lifecycle's (`inbox-lifecycle.ts`).
  const key = phase(inboxKeyLifecycle);
  const { provider, seed, binding: bindingText } = await readSeed(spec, deps);
  if (seed === undefined) {
    key.fire("observe_none");
    throw new ActionNeededError(
      `no inbox is open on host ${spec.id}: run \`secrets inbox open --host ${spec.id}\` first and use the link it prints`,
    );
  }
  key.fire("observe_key");

  let value: string;
  let publicKey: string;
  try {
    const pair = await keypairOf(seed);
    publicKey = pair.publicKey;
    value = await open(pair.privateKey, pair.publicKey, text);
  } catch {
    // Nothing of the cause: a wrong key, a damaged text and a used one look alike.
    key.fire("refuse");
    throw new ActionNeededError(NOT_SEALED_TO_THIS_INBOX);
  }
  key.fire("unseal");
  /** A refusal after the text opened: the key is kept (`keep-key`), so what was wrong can be fixed. */
  const refuse = (message: string): never => {
    key.fire("refuse");
    throw new ActionNeededError(message);
  };
  // What the inbox was opened for. The text opened, so it was sealed to this key; the record says whether
  // this key was made for the thing the caller reads it for.
  const binding = readBinding(bindingText);
  if (!binding || binding.publicKey !== publicKey)
    return refuse(
      `secrets inbox ${verb}: this inbox has no record of what it was opened for (its record is missing or damaged): nothing was stored. Open the inbox again and use the new link`,
    );
  const age = deps.now().getTime() - Date.parse(binding.createdAt);
  if (!Number.isFinite(age) || age > INBOX_MAX_AGE_MS)
    return refuse(
      `secrets inbox ${verb}: this inbox was opened more than an hour ago, so it takes no text now: nothing was stored. Open it again and use the new link`,
    );
  if (want.kind === "names" && binding.kind !== "names")
    return refuse(
      `secrets inbox ${verb}: this inbox was opened for ${binding.purpose}, not for secret values: nothing was stored. Hand the text to the verb that opened it, or open the inbox again`,
    );
  if (want.kind === "purpose") {
    if (binding.kind !== "purpose")
      return refuse(
        `secrets inbox ${verb}: this inbox was opened for secret values, not for a GitHub App code: nothing was stored. Open the inbox again with the App's link`,
      );
    if (binding.purpose.toLowerCase() !== want.purpose.toLowerCase())
      return refuse(
        `secrets inbox ${verb}: this inbox was opened for ${binding.purpose}, not for ${want.purpose}: nothing was stored. Use the verb and the inputs the link was made for, or open the inbox again`,
      );
  }
  if (!value) return refuse(`secrets inbox ${verb}: the sealed value is empty`);
  if (Buffer.byteLength(value, "utf8") > INBOX_MAX_BYTES)
    return refuse(
      `secrets inbox ${verb}: the sealed value is over ${INBOX_MAX_BYTES / 1024} KiB`,
    );
  sharedMasker.add([value]);
  return {
    provider,
    value,
    binding,
    refuse,
    async burn(source) {
      // The provider has no delete: a fresh random seed kills the ciphertext.
      key.fire("burn");
      const next = freshSeed();
      sharedMasker.add([next]);
      await provider.set!(INBOX_SEED, next, source);
    },
  };
}
