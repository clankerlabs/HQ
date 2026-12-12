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
 *      through the GitHub API, store `<purpose>AppId` and
 *      `<purpose>AppPrivateKey`, burn the inbox key, and verify.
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
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { appJwt } from "../container/org-token.js";
import type { HostSpec } from "../schema/host.js";
import {
  appSecretNames,
  buildManifest,
  exchangeManifestCode,
  githubApiBase,
  GITHUB_WEB,
  newAppUrl,
  storeApp,
  type AppManifest,
  type StoredApp,
} from "../setup/github-app.js";
import { openState, secretsProvider, type HostEngineDeps } from "./engine.js";
import {
  describePermissions,
  GITHUB_APP_PURPOSES,
  githubAppNames,
  legacyGithubAppNames,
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
  const { name: repoName } = parseRepository(o.repository);
  const p = GITHUB_APP_PURPOSES[o.purpose];
  const name = o.name ?? `${repoName}-${o.purpose}`.slice(0, APP_NAME_MAX);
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

async function storedApp(
  provider: SecretsProvider,
  purpose: AppPurpose,
): Promise<
  { appId: string; privateKey: string; legacyNames?: string[] } | undefined
> {
  // The current names first; for one release the names the purpose had before its rename are read
  // when the current ones are not stored.
  const read = async (n: { appId: string; privateKey: string }) => {
    try {
      const got = await provider.resolve([n.appId, n.privateKey]);
      const privateKey = got[n.privateKey]!;
      sharedMasker.add([privateKey]);
      return { appId: got[n.appId]!, privateKey };
    } catch (e) {
      if (e instanceof MissingSecretsError) return undefined;
      throw e;
    }
  };
  const current = await read(githubAppNames(purpose));
  if (current) return current;
  const old = legacyGithubAppNames(purpose);
  const found = old ? await read(old) : undefined;
  return found && old
    ? { ...found, legacyNames: [old.appId, old.privateKey] }
    : undefined;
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
 * link that creates the App.
 */
export async function setupAppLink(
  spec: HostSpec,
  o: AppSetupOptions,
  deps: Deps,
): Promise<LinkOutcome> {
  parseRepository(o.repository);
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const found = await storedApp(provider, o.purpose);
  let note: string | undefined;
  if (found) {
    const { legacyNames, ...stored } = found;
    const v = await verifyGithubApp({
      purpose: o.purpose,
      repository: o.repository,
      ...stored,
      fetch: deps.fetch,
      ...(o.webBase ? { webBase: o.webBase } : {}),
    });
    const old = legacyNames
      ? `the App is stored under the old names (${legacyNames.join(", ")}), read for one release: store it as ${githubAppNames(o.purpose).appId} and ${githubAppNames(o.purpose).privateKey}`
      : undefined;
    if (v.ok)
      return { kind: "verified", slug: v.slug, ...(old ? { note: old } : {}) };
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
 * A failed exchange keeps the inbox key, so a transient failure can be retried
 * with the same sealed text; a spent code says so.
 */
export async function setupAppAccept(
  spec: HostSpec,
  o: AppSetupOptions,
  sealedCode: string,
  deps: Deps,
  now?: () => number,
): Promise<AcceptOutcome> {
  parseRepository(o.repository);
  const { provider, value: code } = await readSealed(
    spec,
    "accept",
    sealedCode,
    deps,
  );
  const apiBase = githubApiBase(o.webBase ?? GITHUB_WEB);
  let app;
  try {
    app = await exchangeManifestCode(code.trim(), deps.fetch, apiBase);
  } catch (e) {
    // Never the code: the message is the exchange's own and names none.
    throw new ActionNeededError((e as Error).message);
  }
  sharedMasker.add([app.pem]);
  const n = githubAppNames(o.purpose);
  const written: string[] = [];
  // The id goes LAST: an id is never stored before its key.
  for (const [name, val] of [
    [n.privateKey, app.pem],
    [n.appId, String(app.id)],
  ] as const) {
    try {
      await provider.set!(name, val);
      written.push(name);
    } catch (e) {
      throw new Error(
        `storing ${name} failed (${(e as Error).message}); stored so far: ${written.length ? written.join(", ") : "nothing"}. The App ${app.slug} (id ${app.id}) exists at ${app.html_url} and its key is not kept anywhere else: delete the App there and run the setup again`,
      );
    }
  }
  await burnInbox(provider);
  deps.log(`secrets ${written.join(", ")} set in ${provider.describe()}`);
  const verify = await verifyGithubApp({
    purpose: o.purpose,
    repository: o.repository,
    appId: String(app.id),
    privateKey: app.pem,
    fetch: deps.fetch,
    ...(now ? { now } : {}),
    ...(o.webBase ? { webBase: o.webBase } : {}),
  });
  return { stored: written, slug: app.slug, verify };
}

// ── the host's own sign-in App, from a phone ──────────────────────────────────

export type SignInLinkOutcome =
  | { kind: "stored"; names: string[] }
  | { kind: "link"; link: string; publicKey: string };

/**
 * `setup github-app --link`: the App a host's gateway signs people in with (`setup/github-app.ts`), made
 * with no browser on the machine that runs the engine. An App already in the store is left alone (a second
 * one would orphan the first). Otherwise the inbox is opened and the link carries the host's manifest to
 * the same static page the release Apps use, which returns the one-time code sealed.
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
  const names = Object.values(appSecretNames(spec));
  const manifest = buildManifest(spec, { name: o.name, redirectUrl: o.page });
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const held = new Set(await provider.list());
  if (names.every((n) => held.has(n))) return { kind: "stored", names };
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
 * tried again.
 */
export async function signInAppAccept(
  spec: HostSpec,
  sealedCode: string,
  deps: Deps,
  webBase: string = GITHUB_WEB,
): Promise<StoredApp> {
  const { provider, value: code } = await readSealed(
    spec,
    "accept",
    sealedCode,
    deps,
  );
  let app;
  try {
    app = await exchangeManifestCode(
      code.trim(),
      deps.fetch,
      githubApiBase(webBase),
    );
  } catch (e) {
    // Never the code: the message is the exchange's own and names none.
    throw new ActionNeededError((e as Error).message);
  }
  sharedMasker.add([app.pem, app.client_secret]);
  const stored = await storeApp(spec, provider, app, webBase);
  await burnInbox(provider);
  deps.log(`secrets ${stored.stored.join(", ")} set in ${provider.describe()}`);
  return stored;
}
