/**
 * The secret inbox: store secrets in a host's store from a phone, with no CLI on the device and no secret
 * in a workflow input. ONE flow:
 *
 * 1. `open` makes a one-time key in the host's own store (`secretInboxSeed`, a random seed) and prints a
 *    link to the seal page: the key's PUBLIC half, the names to fill in and where the HQ repository is.
 * 2. The person opens the link, types each value and taps Seal, then Send: the page seals the values in the
 *    browser (X25519, HKDF, AES-256-GCM, WebCrypto only) and opens GitHub's new-file page holding the
 *    ciphertext as `.hq/inbox/<host>/<key id>.sealed`. They tap Commit.
 * 3. That push runs `accept`, which opens the file for the open key, stores every value (all or none) and
 *    REPLACES the seed, so the same ciphertext can never be accepted twice.
 *
 * The seed and the values are never printed, logged or put in an error.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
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
/**
 * What a release workflow reads from the store that is no GitHub App and no host secret: the token of a
 * package's FIRST publish to the registry (`npm.yml`; after it the package trusts the workflow and the
 * stored token is not read again).
 */
const PUBLISH_SECRET_NAMES = ["npmToken"];
/** The static page that seals a value in the browser: the project's own site, never a host, and it makes no request. */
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

/** Where the seal page's Send button leads: this HQ repository, its branch, and the host whose inbox it is. */
export interface SealReturn {
  repository: string;
  branch: string;
  host: string;
}

// The seal page accepts exactly these shapes (apps/hqrepo/public/seal/index.html), so a link the engine
// makes is never one the page ignores.
const RETURN_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const RETURN_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const RETURN_HOST = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** `owner/repo` or `owner/repo@branch` (the branch is `main` when left out) as a return address for host `host`. */
export function parseSealReturn(text: string, host: string): SealReturn {
  const [repository = "", branch = "main", ...rest] = text.trim().split("@");
  if (
    rest.length ||
    !RETURN_REPO.test(repository) ||
    /^\.+$/.test(repository.split("/")[1]!) ||
    !RETURN_BRANCH.test(branch) ||
    /\.\.|\/\/|\/$|\.$|\.lock$/.test(branch)
  )
    throw new ActionNeededError(
      "--return must be <owner>/<repository> or <owner>/<repository>@<branch>: the HQ repository the page's Send button writes to",
    );
  if (!RETURN_HOST.test(host))
    throw new ActionNeededError(
      `--return needs a host id of lower-case letters, digits and dashes (got \`${host}\`)`,
    );
  return { repository, branch, host };
}

/**
 * The link that opens the seal page ready to use: the inbox's PUBLIC key, the names to fill in and the
 * return address (the HQ repository, its branch, the host), all in the fragment, which a browser never
 * sends anywhere. A phone needs only to tap it.
 */
export function sealLink(
  page: string,
  publicKey: string,
  names: readonly string[],
  to: SealReturn,
): string {
  assertHttpsPage(page, "the seal page");
  const frag = new URLSearchParams({
    k: publicKey,
    n: names.join(","),
    r: to.repository,
    b: to.branch,
    h: to.host,
  });
  return `${page}#${frag.toString().replace(/%2C/g, ",").replace(/%2F/g, "/")}`;
}

/** The longest value an inbox takes, in bytes. */
const INBOX_MAX_BYTES = 64 * 1024;

type Deps = HostEngineDeps;

/**
 * The names `accept` may store: the ones this host's spec reads (required and
 * optional, `hostSecretNames` and `optionalHostSecretNames`, so a spec that
 * points a field at another stored name is followed) plus the id and key of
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
      ...optionalHostSecretNames(spec),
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
  const seed = freshSeed();
  sharedMasker.add([seed]);
  await secretsSet(spec, INBOX_SEED, seed, deps);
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
 * `secrets inbox accept --host <id>`: the file the seal page's Send button committed to the HQ,
 * `inbox/<host id>/<first 12 characters of the open key's public half>.sealed`. Open it with that key, check
 * EVERY name before storing anything (one bad name stores nothing and keeps the key), store the values, burn
 * the key once. A file sealed to an older key, or any file when no inbox is open, is STALE: named, never
 * opened, safe to delete. No file is not an error (a push that touched another path must not fail a run).
 * `dir` is the HQ folder.
 */
export async function inboxAccept(
  spec: HostSpec,
  dir: string,
  deps: Deps,
): Promise<{ stored: { name: string; bytes: number }[]; stale: string[] }> {
  const folder = path.join(dir, "inbox", spec.id);
  const files = fs.existsSync(folder)
    ? fs
        .readdirSync(folder)
        .filter((f) => f.endsWith(".sealed"))
        .sort()
    : [];
  if (!files.length) return { stored: [], stale: [] };
  const { seed } = await readSeed(spec, deps);
  const current = seed
    ? `${(await keypairOf(seed)).publicKey.slice(0, 12)}.sealed`
    : undefined;
  const stale = files.filter((f) => f !== current);
  if (!current || !files.includes(current)) return { stored: [], stale };

  const { provider, value } = await readSealed(
    spec,
    "accept",
    fs.readFileSync(path.join(folder, current), "utf8"),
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
      "secrets inbox accept: the sealed file does not hold named values: open the inbox again and send from the new link",
    );
  for (const [name] of entries) assertInboxName(spec, name, "accept");
  sharedMasker.add(entries.map(([, v]) => v as string));
  const stored: { name: string; bytes: number }[] = [];
  for (const [name, v] of entries) {
    await provider.set!(name, v as string);
    deps.log(`secret ${name} set in ${provider.describe()}`);
    stored.push({ name, bytes: Buffer.byteLength(v as string, "utf8") });
  }
  await burnInbox(provider);
  return { stored, stale };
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
      `secrets inbox ${verb}: the sealed text is empty`,
    );
  const { provider, seed } = await readSeed(spec, deps);
  if (seed === undefined)
    throw new ActionNeededError(
      `no inbox is open on host ${spec.id}: run \`secrets inbox open --host ${spec.id}\` first and use the link it prints`,
    );

  let value: string;
  try {
    const { privateKey, publicKey } = await keypairOf(seed);
    value = await open(privateKey, publicKey, text);
  } catch {
    // Nothing of the cause: a wrong key, a damaged text and a used one look alike.
    throw new ActionNeededError(
      "not sealed to this host's open inbox (run `secrets inbox open` again and use the new link)",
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
