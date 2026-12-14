/**
 * Agent-driven setup of a GitHub App for one named purpose, with one approval
 * from a person.
 *
 * GitHub's manifest flow hands the App's private key straight to the program
 * that exchanges the one-time code, so the key never passes through a person
 * or a clipboard. What stays a person's is the approval of the App, and then
 * its install on the one repository (GitHub has no manifest key for that).
 *
 * The flow, for a host:
 *   1. `link`: open the host's inbox (`host/inbox.ts`), build the manifest and
 *      a link that opens the form pre-filled. The link goes in the run
 *      summary. The inbox's PUBLIC key rides in the manifest flow's `state`
 *      value, which GitHub echoes back, so the page GitHub returns the person
 *      to can seal the code to it.
 *   2. The person approves the App on GitHub and installs it on the one
 *      repository. The return page shows the one-time code SEALED to the
 *      inbox key; the person hands that sealed text to `accept`.
 *   3. `accept`: open the sealed code with the stored inbox key, exchange it
 *      through the GitHub API, store `<purpose>AppPrivateKey` and then
 *      `<purpose>AppId`, burn the inbox key, and verify. A record with no
 *      secret in it (`<purpose>AppIntent`) is written before the exchange and
 *      before the key, so a run that stops partway is finished or named by
 *      the next one (`app-setup.machine.ts`).
 *   4. `verify`: sign as the App, find its installation on the repository,
 *      mint a one-repository token with exactly the purpose's permissions the
 *      way the release workflow does, and read the repository with it.
 *
 * The code is single use and short lived, but it is NOT harmless in the open:
 * the conversion endpoint needs no authentication, so whoever reads a code
 * before the engine does can take the key. It is therefore only ever taken
 * sealed. No value here is printed, logged or put in an error.
 */
import { ActionNeededError } from "../action-needed.js";
import { sharedMasker } from "../providers/secrets/mask.js";
import type { SecretsProvider } from "../providers/secrets/types.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { appJwt } from "../container/org-token.js";
import type { HostSpec } from "../schema/host.js";
import {
  appSecretNames,
  assertManifestCode,
  buildManifest,
  CodeRefusedError,
  defaultAppName,
  exchangeManifestCode,
  githubApiBase,
  GITHUB_WEB,
  newAppUrl,
  storeApp,
  storeFailure,
  type AppConversion,
  type AppManifest,
  type StoredApp,
} from "../setup/github-app.js";
import {
  appIntentName,
  appSetupEffects,
  appSetupStateOf,
  keyFingerprint,
  readIntent,
  type AppIntent,
  type AppObservation,
  type AppSetupState,
} from "./app-setup.machine.js";
import { openState, secretsProvider, type HostEngineDeps } from "./engine.js";
import {
  describePermissions,
  GITHUB_APP_PURPOSES,
  githubAppNames,
  purposePermissions,
  type AppPurpose,
  type PermissionAccess,
} from "./github-app-purposes.js";
import { assertHttpsPage, burnInbox, openInbox, readSealed } from "./inbox.js";

export {
  APP_PURPOSE_NAMES,
  describePermissions,
  githubAppNames,
  purposePermissions,
  resolveAppPurpose,
  type AppPurpose,
} from "./github-app-purposes.js";

type Deps = HostEngineDeps;

/** The static page the setup link opens: the project's own site, not a host. */
export const APP_PAGE_DEFAULT = "https://hqrepo.com/app/";

/** The GitHub App name limit. */
const APP_NAME_MAX = 34;
const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

export function parseRepository(repository: string): {
  owner: string;
  name: string;
} {
  const m = REPO.exec(repository);
  if (!m || m[2] === "." || m[2] === "..")
    throw new ActionNeededError(
      `the repository must be one \`owner/name\` (got \`${repository}\`): the App is limited to exactly one`,
    );
  return { owner: m[1]!, name: m[2]! };
}

/** A purpose App's name when `--name` gives none: `<repository name>-<purpose>`, cut to GitHub's limit. */
function defaultPurposeAppName(
  repository: string,
  purpose: AppPurpose,
): string {
  return `${parseRepository(repository).name}-${purpose}`.slice(
    0,
    APP_NAME_MAX,
  );
}

export interface PurposeManifest {
  name: string;
  url: string;
  redirect_url: string;
  description: string;
  public: false;
  default_permissions: Record<string, "read" | "write">;
  default_events: string[];
  request_oauth_on_install: false;
}

/**
 * The manifest for one purpose and one repository: the purpose's
 * permissions (each with its access, `metadata: read` included) and no more,
 * no event, no webhook, no sign-in. `redirectUrl` is the page
 * GitHub sends the person back to with the one-time code.
 */
export function buildPurposeManifest(o: {
  purpose: AppPurpose;
  repository: string;
  redirectUrl: string;
  name?: string | undefined;
  webBase?: string | undefined;
}): PurposeManifest {
  const p = GITHUB_APP_PURPOSES[o.purpose];
  const name = o.name ?? defaultPurposeAppName(o.repository, o.purpose);
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name) || name.length > APP_NAME_MAX)
    throw new ActionNeededError(
      `the App name must be 1 to ${APP_NAME_MAX} letters, digits, spaces, dots, dashes or underscores (GitHub's limit): got \`${name}\``,
    );
  if (!/^https:\/\/[^\s#]+$/.test(o.redirectUrl))
    throw new ActionNeededError(
      "the return page must be an https address without a fragment",
    );
  return {
    name,
    url: `${o.webBase ?? GITHUB_WEB}/${o.repository}`,
    redirect_url: o.redirectUrl,
    description: `An App that ${p.what}. Its permissions: ${describePermissions(p.permissions)}.`,
    public: false,
    default_permissions: purposePermissions(o.purpose),
    default_events: [],
    request_oauth_on_install: false,
  };
}

/**
 * The pre-filled form link. GitHub's manifest form can only be reached by a
 * POST, so the link opens the project's static page (`page`) with the
 * manifest and GitHub's address in the URL FRAGMENT (never sent to a server);
 * the page posts the form and, on the return, seals the code it is given to
 * the key in `state`. `state` is the inbox's public key.
 */
export function buildSetupLink(o: {
  manifest: PurposeManifest | AppManifest;
  page: string;
  state: string;
  org?: string | undefined;
  webBase?: string | undefined;
}): string {
  assertHttpsPage(o.page, "the setup page");
  const action = newAppUrl(o.webBase ?? GITHUB_WEB, { org: o.org }, o.state);
  const fragment = new URLSearchParams({
    manifest: JSON.stringify(o.manifest),
    action,
  });
  return `${o.page}#${fragment.toString()}`;
}

// ── verify ────────────────────────────────────────────────────────────────────

type VerifyReason =
  | "not_stored"
  | "key_rejected"
  | "not_installed"
  | "permission_missing"
  | "scope_wider"
  | "repository_unreadable"
  | "github_error";

export type VerifyResult =
  | { ok: true; slug: string; installationId: number }
  | {
      ok: false;
      reason: VerifyReason;
      message: string;
      /** Where a person installs the App, when it is the install that is missing. */
      installUrl?: string;
    };

const fail = (
  reason: VerifyReason,
  message: string,
  extra: { installUrl?: string } = {},
): VerifyResult => ({ ok: false, reason, message, ...extra });

const json = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const LEVELS: Record<string, number> = { read: 1, write: 2, admin: 3 };
/** An access as a number, for comparing; anything GitHub does not name is 0 (none). */
const rank = (a: unknown): number =>
  typeof a === "string" ? (LEVELS[a] ?? 0) : 0;

/** The permissions `want` names that `held` lacks or holds at a lower access. */
function shortOf(
  want: Readonly<Record<string, PermissionAccess>>,
  held: Record<string, unknown>,
): string[] {
  return Object.entries(want)
    .filter(([k, a]) => rank(held[k]) < rank(a))
    .map(([k]) => k);
}

const describeHeld = (held: Record<string, unknown>): string =>
  Object.keys(held).length
    ? Object.entries(held)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join(", ")
    : "no permission";

/**
 * The refusal for a permission the installation or the token lacks: which permission and access,
 * and the fix (the person who owns the installation accepts the App's updated permissions).
 */
function permissionMissingMessage(
  purpose: AppPurpose,
  repository: string,
  names: string[],
  detail: string,
): string {
  const want = GITHUB_APP_PURPOSES[purpose].permissions as Record<
    string,
    PermissionAccess
  >;
  const list = names.map((k) => `${k}: ${want[k] ?? "?"}`).join(", ");
  return `the ${purpose} App's installation does not grant ${list} on ${repository} (${detail}): open the installation page and accept the App's updated permissions (an owner of the account that installed it does this); if the App's own settings do not list them yet, add them there first, under Permissions and events`;
}

/** The page where one installation's permissions are accepted; the install page when its owner is unknown. */
function installationSettingsUrl(
  web: string,
  id: number,
  account: unknown,
  fallback: string,
): string {
  const a = (account ?? {}) as { login?: unknown; type?: unknown };
  const login = typeof a.login === "string" ? a.login : "";
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) return fallback;
  return a.type === "Organization"
    ? `${web}/organizations/${login}/settings/installations/${id}`
    : `${web}/settings/installations/${id}`;
}

/**
 * Mint a token the way the release workflow does and read the repository.
 *
 * Signs as the App (`GET /app`), asks for the repository's installation
 * (`GET /repos/{r}/installation`), mints an installation token limited to that
 * one repository and the purpose's permissions, checks GitHub granted exactly
 * those (a missing permission or a lower access is `permission_missing`, one
 * more or a higher access is `scope_wider`), and reads the repository with the
 * token. The token is masked and revoked; nothing of it is returned.
 */
export async function verifyGithubApp(o: {
  purpose: AppPurpose;
  repository: string;
  appId: string;
  privateKey: string;
  fetch: FetchLike;
  now?: () => number;
  apiBase?: string;
  webBase?: string;
}): Promise<VerifyResult> {
  const { name } = parseRepository(o.repository);
  const want = purposePermissions(o.purpose);
  const api = o.apiBase ?? githubApiBase(o.webBase ?? GITHUB_WEB);
  const now = o.now ?? (() => Date.now());
  const head = (token: string) => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "orchestrator-app-setup",
  });
  let jwt: string;
  try {
    jwt = appJwt(o.appId, o.privateKey, Math.floor(now() / 1000));
  } catch {
    return fail(
      "key_rejected",
      `the stored ${o.purpose}AppPrivateKey is not a private key (a PEM) the engine can sign with`,
    );
  }
  const me = await o.fetch(`${api}/app`, { headers: head(jwt) });
  if (me.status === 401 || me.status === 404)
    return fail(
      "key_rejected",
      `GitHub did not accept the stored ${o.purpose} App (${me.status}): ${o.purpose}AppId and ${o.purpose}AppPrivateKey are not a pair GitHub knows`,
    );
  if (!me.ok)
    return fail("github_error", `GitHub answered ${me.status} to GET /app`);
  const slug = String(json(await me.text()).slug ?? "");
  const installUrl = `${o.webBase ?? GITHUB_WEB}/apps/${encodeURIComponent(slug || "<app>")}/installations/new`;

  const inst = await o.fetch(`${api}/repos/${o.repository}/installation`, {
    headers: head(jwt),
  });
  if (inst.status === 404)
    return fail(
      "not_installed",
      `the App is not installed on ${o.repository}: install it on that one repository`,
      { installUrl },
    );
  if (!inst.ok)
    return fail(
      "github_error",
      `GitHub answered ${inst.status} asking for the App's installation on ${o.repository}`,
    );
  const instBody = json(await inst.text());
  const installationId = Number(instBody.id);
  if (!Number.isInteger(installationId))
    return fail("github_error", "GitHub's installation answer carries no id");
  // Where the permissions of THIS installation are accepted, when GitHub says whose it is.
  const settingsUrl = installationSettingsUrl(
    o.webBase ?? GITHUB_WEB,
    installationId,
    instBody.account,
    installUrl,
  );

  const mint = await o.fetch(
    `${api}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: { ...head(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({
        repositories: [name],
        permissions: want,
      }),
    },
  );
  if (mint.status === 422 || mint.status === 403) {
    // The installation lists what it holds: name what is short of the purpose's set.
    const held = (instBody.permissions ?? {}) as Record<string, unknown>;
    const short = shortOf(want, held);
    return fail(
      "permission_missing",
      permissionMissingMessage(
        o.purpose,
        o.repository,
        short.length ? short : Object.keys(want),
        `GitHub answered ${mint.status}`,
      ),
      { installUrl: settingsUrl },
    );
  }
  if (!mint.ok)
    return fail(
      "github_error",
      `GitHub answered ${mint.status} to the installation token request`,
    );
  const minted = json(await mint.text());
  const token = typeof minted.token === "string" ? minted.token : "";
  if (!token)
    return fail("github_error", "GitHub's token answer carries no token");
  sharedMasker.add([token]);
  try {
    const granted = (minted.permissions ?? {}) as Record<string, unknown>;
    const short = shortOf(want, granted);
    if (short.length)
      return fail(
        "permission_missing",
        permissionMissingMessage(
          o.purpose,
          o.repository,
          short,
          `the token carries ${describeHeld(granted)}`,
        ),
        { installUrl: settingsUrl },
      );
    const repos = Array.isArray(minted.repositories)
      ? (minted.repositories as { full_name?: string }[])
      : [];
    const extra = Object.keys(granted).filter(
      (k) => !(k in want) || rank(granted[k]) > rank(want[k]),
    );
    if (
      extra.length ||
      repos.length !== 1 ||
      repos[0]?.full_name?.toLowerCase() !== o.repository.toLowerCase()
    )
      return fail(
        "scope_wider",
        `the token is not limited to ${describePermissions(want)} on ${o.repository} alone${extra.length ? ` (it also carries ${extra.map((k) => `${k}: ${String(granted[k])}`).join(", ")})` : ""}: refusing to call this App set up`,
      );
    const read = await o.fetch(`${api}/repos/${o.repository}`, {
      headers: head(token),
    });
    if (!read.ok)
      return fail(
        "repository_unreadable",
        `the token could not read ${o.repository} (GitHub answered ${read.status})`,
        { installUrl },
      );
    return { ok: true, slug, installationId };
  } finally {
    // Best effort: the token dies in an hour anyway.
    await o
      .fetch(`${api}/installation/token`, {
        method: "DELETE",
        headers: head(token),
      })
      .catch(() => undefined);
  }
}

// ── store, link, accept ───────────────────────────────────────────────────────

/** What the store holds of one App: its intent record, its key and its id (the key masked), and every stored name. */
async function observeApp(
  provider: SecretsProvider,
  names: { appId: string; privateKey: string },
  intentName: string,
): Promise<AppObservation & { held: Set<string>; state: AppSetupState }> {
  const held = new Set(await provider.list());
  const want = [intentName, names.privateKey, names.appId].filter((n) =>
    held.has(n),
  );
  const got = want.length ? await provider.resolve(want) : {};
  const key = got[names.privateKey];
  if (key) sharedMasker.add([key]);
  const seen = {
    intent: readIntent(got[intentName]),
    key,
    id: got[names.appId],
  };
  return { ...seen, held, state: appSetupStateOf(seen) };
}

const CLOSED: AppIntent = { phase: "closed" };

/** The note for a run that stopped while it exchanged the code: GitHub may have made the App. */
function lostExchange(intent: AppIntent): string {
  const at = intent.phase === "exchanging" ? intent : undefined;
  return `an earlier run stopped while it exchanged GitHub's one-time code${at ? ` (${at.at})` : ""}, before it stored anything: GitHub may have made the App ${at?.name ?? "it was setting up"} without its key, which is not kept anywhere. If the App is there (GitHub: Settings, Developer settings, GitHub Apps), delete it; then run the setup again for a new link`;
}

/** The note for an App whose key a stopped run lost: its page, for the person to delete it. */
function orphaned(intent: AppIntent): string {
  if (intent.phase !== "exchanged") return lostExchange(intent);
  return `an earlier run made the App ${intent.slug} (id ${intent.id}) and stopped before it stored the App's key, which is not kept anywhere else: delete the App at ${intent.html_url}, then run the setup again for a new link`;
}

/**
 * Say what a stopped run left (`report-orphan`, `report-lost-exchange`) and close the record, so the run
 * after this one makes the next App. The inbox key is left as it is.
 */
async function reportAndClose(
  provider: SecretsProvider,
  intentName: string,
  seen: AppObservation,
  effects: readonly string[],
): Promise<never> {
  if (effects.includes("close-record"))
    await provider.set!(intentName, JSON.stringify(CLOSED));
  throw new ActionNeededError(
    effects.includes("report-orphan")
      ? orphaned(seen.intent)
      : lostExchange(seen.intent),
  );
}

/**
 * The exchange, recorded first (`record-exchanging`), so a run killed while GitHub answers leaves a
 * record the next run reads. A code GitHub does not know created nothing: the record is closed again.
 * Anything less clear keeps the record. Never the code in a message: each is the exchange's own.
 */
async function recordedExchange(
  provider: SecretsProvider,
  intentName: string,
  state: AppSetupState,
  code: string,
  fetch: FetchLike,
  apiBase: string,
  name: string | undefined,
): Promise<AppConversion> {
  const retry = state === "exchanging";
  if (appSetupEffects(state, "accept").includes("record-exchanging")) {
    const record: AppIntent = {
      phase: "exchanging",
      at: new Date().toISOString(),
      ...(name ? { name } : {}),
    };
    await provider.set!(intentName, JSON.stringify(record));
  }
  try {
    return await exchangeManifestCode(code, fetch, apiBase);
  } catch (e) {
    if (!(e instanceof CodeRefusedError)) {
      appSetupEffects("exchanging", "exchange_unknown");
      throw new ActionNeededError((e as Error).message);
    }
    const effects = appSetupEffects("exchanging", "exchange_refused", {
      retry,
    });
    // The record of the run that stopped, read before it is closed.
    const before = retry
      ? readIntent((await provider.resolve([intentName]))[intentName])
      : CLOSED;
    if (effects.includes("close-record"))
      await provider.set!(intentName, JSON.stringify(CLOSED));
    throw new ActionNeededError(
      effects.includes("report-lost-exchange")
        ? `${e.message}. ${lostExchange(before)}`
        : e.message,
    );
  }
}

export interface AppSetupOptions {
  purpose: AppPurpose;
  /** `owner/name`: the one repository the App is limited to. */
  repository: string;
  /** The static page the link opens (and GitHub returns to). */
  page: string;
  /** The organisation that owns the App; absent: the approving person's account. */
  org?: string | undefined;
  name?: string | undefined;
  webBase?: string | undefined;
}

export type LinkOutcome =
  | { kind: "verified"; slug: string; note?: string }
  | { kind: "install"; message: string; installUrl: string }
  | { kind: "link"; link: string; publicKey: string; note?: string }
  | { kind: "failed"; message: string };

/**
 * `setup app link`: where does this purpose stand, and what is the ONE next
 * step? A stored App that verifies is done. A stored App that is not yet
 * installed asks for the install. Anything else opens the inbox and makes the
 * link that creates the App. A run that stopped partway is finished here when
 * the key is stored (`key_stored`), and named once when it is not (an App that
 * may exist without its key), instead of making another App.
 */
export async function setupAppLink(
  spec: HostSpec,
  o: AppSetupOptions,
  deps: Deps,
): Promise<LinkOutcome> {
  parseRepository(o.repository);
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const n = githubAppNames(o.purpose);
  const intentName = appIntentName(o.purpose);
  const seen = await observeApp(provider, n, intentName);
  const effects = appSetupEffects(seen.state, "link", {
    stored: seen.key !== undefined && seen.id !== undefined,
  });
  if (effects.includes("close-record"))
    return reportAndClose(provider, intentName, seen, effects);
  let note: string | undefined;
  let appId = seen.id;
  if (effects.includes("write-id") && seen.intent.phase === "exchanged") {
    appId = String(seen.intent.id);
    await provider.set!(n.appId, appId);
    note = `an earlier run stopped before it stored ${n.appId}: it is stored now`;
  }
  if (effects.includes("check-stored")) {
    const v = await verifyGithubApp({
      purpose: o.purpose,
      repository: o.repository,
      appId: appId!,
      privateKey: seen.key!,
      fetch: deps.fetch,
      ...(o.webBase ? { webBase: o.webBase } : {}),
    });
    if (v.ok)
      return { kind: "verified", slug: v.slug, ...(note ? { note } : {}) };
    if (v.reason === "not_installed" || v.reason === "permission_missing")
      return {
        kind: "install",
        message: v.message,
        installUrl: v.installUrl!,
      };
    if (v.reason !== "key_rejected")
      return { kind: "failed", message: v.message };
    note = `${v.message}. The link below makes a new App and its key replaces the stored one.`;
  }
  const { publicKey } = await openInbox(spec, deps);
  const manifest = buildPurposeManifest({
    purpose: o.purpose,
    repository: o.repository,
    redirectUrl: o.page,
    name: o.name,
    webBase: o.webBase,
  });
  return {
    kind: "link",
    link: buildSetupLink({
      manifest,
      page: o.page,
      state: publicKey,
      org: o.org,
      webBase: o.webBase,
    }),
    publicKey,
    ...(note ? { note } : {}),
  };
}

export interface AcceptOutcome {
  /** The stored names (never a value). */
  stored: string[];
  slug: string | undefined;
  verify: VerifyResult;
}

/**
 * `setup app accept`: open the sealed code with the host's inbox key,
 * exchange it, store the App under its purpose's names, burn the inbox key,
 * and verify. A verify that fails (usually: not installed yet) leaves the App
 * stored; `setup app link` says the next step and verifies again.
 *
 * The writes follow the app-setup machine (`app-setup.machine.ts`): the record
 * `exchanging`, the exchange, the record of the App, the key, then the id.
 * A failed exchange keeps the inbox key, so a transient failure can be retried
 * with the same sealed text; a spent code says so. The same sealed text after
 * a run that stopped with the key stored finishes that run and exchanges nothing.
 */
export async function setupAppAccept(
  spec: HostSpec,
  o: AppSetupOptions,
  sealedCode: string,
  deps: Deps,
  now?: () => number,
): Promise<AcceptOutcome> {
  parseRepository(o.repository);
  const { provider, value: sealed } = await readSealed(
    spec,
    "accept",
    sealedCode,
    deps,
  );
  const code = sealed.trim();
  try {
    assertManifestCode(code);
  } catch (e) {
    throw new ActionNeededError((e as Error).message);
  }
  const n = githubAppNames(o.purpose);
  const intentName = appIntentName(o.purpose);
  const seen = await observeApp(provider, n, intentName);
  const verifyAs = (appId: string, privateKey: string) =>
    verifyGithubApp({
      purpose: o.purpose,
      repository: o.repository,
      appId,
      privateKey,
      fetch: deps.fetch,
      ...(now ? { now } : {}),
      ...(o.webBase ? { webBase: o.webBase } : {}),
    });

  if (seen.state === "exchanged" || seen.state === "key_stored") {
    const effects = appSetupEffects(seen.state, "accept");
    if (effects.includes("close-record"))
      return reportAndClose(provider, intentName, seen, effects);
    // `key_stored`: the run that stopped had the key stored; store its id and finish.
    const intent = seen.intent as Extract<AppIntent, { phase: "exchanged" }>;
    await provider.set!(n.appId, String(intent.id));
    await burnInbox(provider);
    deps.log(
      `secrets ${n.privateKey}, ${n.appId} set in ${provider.describe()}`,
    );
    return {
      stored: [n.privateKey, n.appId],
      slug: intent.slug,
      verify: await verifyAs(String(intent.id), seen.key!),
    };
  }

  const app = await recordedExchange(
    provider,
    intentName,
    seen.state,
    code,
    deps.fetch,
    githubApiBase(o.webBase ?? GITHUB_WEB),
    o.name ?? defaultPurposeAppName(o.repository, o.purpose),
  );
  sharedMasker.add([app.pem]);
  const written: string[] = [];
  const write = async (name: string, value: string, mine = true) => {
    try {
      await provider.set!(name, value);
    } catch (e) {
      throw storeFailure(
        name,
        e,
        written,
        app,
        written.includes(n.privateKey),
        "`setup app link`",
      );
    }
    if (mine) written.push(name);
  };
  // Each step is the write the machine names for it. The id goes LAST: an id is never stored before its key.
  appSetupEffects("exchanging", "exchange_ok");
  const record: AppIntent = {
    phase: "exchanged",
    id: app.id,
    slug: app.slug,
    html_url: app.html_url,
    key: keyFingerprint(app.pem) ?? "",
  };
  await write(intentName, JSON.stringify(record), false);
  appSetupEffects("exchanged", "store_key");
  await write(n.privateKey, app.pem);
  appSetupEffects("key_stored", "store_id");
  await write(n.appId, String(app.id));
  await burnInbox(provider);
  deps.log(`secrets ${written.join(", ")} set in ${provider.describe()}`);
  return {
    stored: written,
    slug: app.slug,
    verify: await verifyAs(String(app.id), app.pem),
  };
}

// ── the host's own sign-in App, from a phone ──────────────────────────────────

export type SignInLinkOutcome =
  | { kind: "stored"; names: string[] }
  | { kind: "link"; link: string; publicKey: string };

/** Store what a stopped run of the sign-in App left unstored once its key was (`key_stored`): its client id, then its id. */
async function finishSignInApp(
  provider: SecretsProvider,
  names: ReturnType<typeof appSecretNames>,
  intent: Extract<AppIntent, { phase: "exchanged" }>,
): Promise<void> {
  if (intent.client_id) await provider.set!(names.clientId, intent.client_id);
  await provider.set!(names.appId, String(intent.id));
}

/**
 * `setup github-app --link`: the App a host's gateway signs people in with (`setup/github-app.ts`), made
 * with no browser on the machine that runs the engine. An App already in the store is left alone (a second
 * one would orphan the first). A run that stopped with the key stored is finished here; one that lost the
 * key names its App once. Otherwise the inbox is opened and the link carries the host's manifest to the
 * same static page the release Apps use, which returns the one-time code sealed.
 */
export async function signInAppLink(
  spec: HostSpec,
  o: {
    page: string;
    org?: string | undefined;
    name?: string | undefined;
    webBase?: string | undefined;
  },
  deps: Deps,
): Promise<SignInLinkOutcome> {
  const all = appSecretNames(spec);
  const names = Object.values(all);
  const manifest = buildManifest(spec, { name: o.name, redirectUrl: o.page });
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const intentName = appIntentName("signin");
  const seen = await observeApp(provider, all, intentName);
  const effects = appSetupEffects(seen.state, "link", {
    stored: names.every((n) => seen.held.has(n)),
  });
  if (effects.includes("close-record"))
    return reportAndClose(provider, intentName, seen, effects);
  if (effects.includes("write-id") && seen.intent.phase === "exchanged")
    await finishSignInApp(provider, all, seen.intent);
  if (effects.includes("check-stored")) return { kind: "stored", names };
  const { publicKey } = await openInbox(spec, deps);
  return {
    kind: "link",
    link: buildSetupLink({
      manifest,
      page: o.page,
      state: publicKey,
      org: o.org,
      webBase: o.webBase,
    }),
    publicKey,
  };
}

/**
 * `setup github-app --sealed`: open the sealed one-time code, exchange it, store the App under the names
 * the host spec reads, burn the inbox key. A failed exchange keeps the key, so the same sealed text can be
 * tried again; after a run that stopped with the key stored, the same text finishes it.
 */
export async function signInAppAccept(
  spec: HostSpec,
  sealedCode: string,
  deps: Deps,
  webBase: string = GITHUB_WEB,
): Promise<StoredApp> {
  const { provider, value: sealed } = await readSealed(
    spec,
    "accept",
    sealedCode,
    deps,
  );
  const code = sealed.trim();
  try {
    assertManifestCode(code);
  } catch (e) {
    throw new ActionNeededError((e as Error).message);
  }
  const all = appSecretNames(spec);
  const intentName = appIntentName("signin");
  const seen = await observeApp(provider, all, intentName);
  let stored: StoredApp;
  if (seen.state === "exchanged" || seen.state === "key_stored") {
    const effects = appSetupEffects(seen.state, "accept");
    if (effects.includes("close-record"))
      return reportAndClose(provider, intentName, seen, effects);
    const intent = seen.intent as Extract<AppIntent, { phase: "exchanged" }>;
    await finishSignInApp(provider, all, intent);
    stored = {
      id: intent.id,
      slug: intent.slug,
      owner: intent.owner,
      settingsUrl: intent.html_url,
      installUrl: `${webBase}/apps/${encodeURIComponent(intent.slug)}/installations/new`,
      stored: [all.privateKey, all.clientId, all.clientSecret, all.appId],
    };
  } else {
    const app = await recordedExchange(
      provider,
      intentName,
      seen.state,
      code,
      deps.fetch,
      githubApiBase(webBase),
      defaultAppName(spec),
    );
    sharedMasker.add([app.pem, app.client_secret]);
    stored = await storeApp(spec, provider, app, webBase);
  }
  await burnInbox(provider);
  deps.log(`secrets ${stored.stored.join(", ")} set in ${provider.describe()}`);
  return stored;
}
