import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { HostSpec } from "../schema/host.js";
import { podGateDefaults } from "../schema/gateway-config.js";
import { secretName } from "../schema/refs.js";
import type { SecretsProvider } from "../providers/secrets/types.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { appJwt } from "../container/org-token.js";
import {
  appIntentName,
  appSetupEffects,
  keyFingerprint,
  type AppIntent,
} from "../host/app-setup.machine.js";

/**
 * `orchestrator setup github-app`: create the ONE GitHub App a host's gateway
 * acts as, from the host spec, with one approval in a browser.
 *
 * GitHub's manifest flow: a page posts a JSON manifest to the owner's
 * "new app" page, the owner confirms, GitHub sends the browser back with a
 * one-time code, and that code is exchanged (once, within the hour) for the
 * App's id, private key and its sign-in client. Nothing is typed into a form
 * and no credential passes through a clipboard.
 *
 * The App is the gateway's whole GitHub identity:
 *   - installation tokens for the pod broker and the repository gate
 *     (`appFrom.appId`, `appFrom.privateKey`);
 *   - its own client id and secret for the sign-in (`githubClientIdFrom`,
 *     `githubClientSecretFrom`), so no second, hand-made OAuth app is needed.
 *
 * What it asks for is exactly what the gateway mints (`apps/gateway/src/github-app.js`
 * `SCOPES`): contents to push (never workflows), actions and issues for a pod's
 * other scopes, metadata to read who may do what. It subscribes to no event and
 * has no webhook.
 *
 * What stays a person's: approving the App (it is created in THEIR account),
 * installing it on the repositories a pod may push to, and the one tick GitHub
 * has no manifest key for (the device flow, for `coordinator login` in a terminal).
 */

/** GitHub's limit on an App's name. */
const APP_NAME_MAX = 34;

export interface GithubAppOwner {
  /** The organisation that will own the App; absent: the signed-in person's own account. */
  org?: string | undefined;
}

export interface AppManifest {
  name: string;
  url: string;
  redirect_url: string;
  callback_urls: string[];
  description: string;
  public: boolean;
  default_permissions: Record<string, "read" | "write">;
  default_events: string[];
  request_oauth_on_install: boolean;
}

/** GitHub's own site; `--github-url` names a server of the owner's instead. */
export const GITHUB_WEB = "https://github.com";

/** The REST base for a web base: `api.github.com`, or `/api/v3` on a server of the owner's. */
export function githubApiBase(webBase: string): string {
  return webBase === GITHUB_WEB
    ? "https://api.github.com"
    : `${webBase}/api/v3`;
}

/** The app's origin the gateway is configured with: `https://app.<zone>`. */
function appOrigin(spec: HostSpec): string {
  return podGateDefaults(spec).appOrigin;
}

/** The App's name when `--name` gives none. */
export function defaultAppName(spec: HostSpec): string {
  return `${spec.id}-orchestrator`.slice(0, APP_NAME_MAX);
}

/**
 * The manifest for this host. `redirectUrl` is where GitHub sends the browser
 * with the one-time code (this machine, for the local hand-off).
 */
export function buildManifest(
  spec: HostSpec,
  o: { name?: string | undefined; redirectUrl: string },
): AppManifest {
  if (!spec.gateway)
    throw new Error(
      `host ${spec.id} has no \`gateway:\` block — the App is the gateway's GitHub identity, so there is nothing to create one for`,
    );
  const name = o.name ?? defaultAppName(spec);
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name) || name.length > APP_NAME_MAX)
    throw new Error(
      `--name must be 1 to ${APP_NAME_MAX} letters, digits, spaces, dots, dashes or underscores (GitHub's limit) — got \`${name}\``,
    );
  const origin = appOrigin(spec);
  return {
    name,
    url: origin,
    redirect_url: o.redirectUrl,
    // Where GitHub returns a person after "Continue with GitHub" in the app.
    callback_urls: [`${origin}/auth/callback/github`],
    description: `Signs people in to ${spec.gateway.host} and hands its developer containers short-lived, one-repository tokens.`,
    public: false,
    default_permissions: {
      // A pod pushes code. It is never given the Workflows permission: a token that could write
      // `.github/workflows` would run a pod's code with the repository's CI and deploy secrets.
      contents: "write",
      // A pod's other scopes.
      actions: "write",
      issues: "write",
      // Who an account is, what a login may do on a repository.
      metadata: "read",
      // Only a host that admits by organisation membership, or ties a board to a team, reads it.
      ...(spec.gateway.githubOrg || spec.gateway.boardTeams
        ? { members: "read" as const }
        : {}),
    },
    default_events: [],
    request_oauth_on_install: false,
  };
}

/** Where the page posts the manifest. */
export function newAppUrl(
  webBase: string,
  owner: GithubAppOwner,
  state: string,
): string {
  const path = owner.org
    ? `/organizations/${encodeURIComponent(owner.org)}/settings/apps/new`
    : "/settings/apps/new";
  return `${webBase}${path}?state=${encodeURIComponent(state)}`;
}

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** The page a person opens: what will be created, and one button. No script. */
export function manifestPage(
  manifest: AppManifest,
  action: string,
  owner: GithubAppOwner,
): string {
  const perms = Object.entries(manifest.default_permissions)
    .map(([k, v]) => `<li><code>${esc(k)}</code>: ${esc(v)}</li>`)
    .join("");
  return `<!doctype html>
<meta charset="utf-8">
<title>Create the GitHub App</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1rem}code{font-size:.95em}</style>
<h1>Create the GitHub App</h1>
<p>This creates a private GitHub App named <strong>${esc(manifest.name)}</strong> in ${
    owner.org
      ? `the <strong>${esc(owner.org)}</strong> organisation`
      : "your own account"
  }. GitHub shows you the same details before anything is created.</p>
<p>It asks for:</p>
<ul>${perms}</ul>
<p>It subscribes to no event and has no webhook.</p>
<form method="post" action="${esc(action)}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<button type="submit">Continue on GitHub</button>
</form>
`;
}

/** What GitHub returns for the one-time code. */
export interface AppConversion {
  id: number;
  slug: string;
  html_url: string;
  client_id: string;
  client_secret: string;
  pem: string;
  owner?: { login?: string };
}

/** GitHub said it does not know the code: the call created nothing (the code was spent, expired or never one). */
export class CodeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeRefusedError";
  }
}

/** Refuse text that is not shaped like GitHub's one-time code, before anything is written or spent. */
export function assertManifestCode(code: string): void {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(code))
    throw new Error("the code GitHub returned is not shaped like one");
}

/** Exchange the one-time code. The answer holds credentials: it is returned, never logged. */
export async function exchangeManifestCode(
  code: string,
  fetchImpl: FetchLike,
  apiBase = "https://api.github.com",
): Promise<AppConversion> {
  assertManifestCode(code);
  const res = await fetchImpl(
    `${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "orchestrator-setup",
      },
    },
  );
  if (res.status === 404 || res.status === 422)
    throw new CodeRefusedError(
      "GitHub does not know that code: it is single-use and expires after an hour — run the setup again",
    );
  if (!res.ok)
    throw new Error(`GitHub answered ${res.status} to the code exchange`);
  let body: Partial<AppConversion>;
  try {
    body = JSON.parse(await res.text()) as Partial<AppConversion>;
  } catch {
    // GitHub spent the code and the answer did not come through: the App exists, its key cannot be had again.
    throw new Error(
      "GitHub answered the code exchange with something that is not JSON — the code is spent and the App may exist without its key: delete it on GitHub (Settings, Developer settings, GitHub Apps) and run the setup again",
    );
  }
  for (const k of ["id", "slug", "client_id", "client_secret", "pem"] as const)
    if (!body[k])
      throw new Error(
        `GitHub's answer to the code exchange carries no \`${k}\``,
      );
  return body as AppConversion;
}

export interface StoredApp {
  id: number;
  slug: string;
  owner: string | undefined;
  settingsUrl: string;
  installUrl: string;
  /** The secret NAMES written (never a value). */
  stored: string[];
}

/** The store names this host's gateway reads the App from: the spec's own references. */
export function appSecretNames(spec: HostSpec): {
  appId: string;
  privateKey: string;
  clientId: string;
  clientSecret: string;
} {
  const g = spec.gateway;
  if (!g) throw new Error(`host ${spec.id} has no \`gateway:\` block`);
  return {
    appId: secretName(g.appFrom.appId),
    privateKey: secretName(g.appFrom.privateKey),
    clientId: secretName(g.githubClientIdFrom),
    clientSecret: secretName(g.githubClientSecretFrom),
  };
}

/** The message for a store write that failed after the exchange: names and the App's public facts only, never a value. */
export function storeFailure(
  name: string,
  cause: unknown,
  written: readonly string[],
  app: { slug: string; id: number; html_url: string },
  keyStored: boolean,
  again: string,
): Error {
  const so = `storing ${name} failed (${(cause as Error).message}); stored so far: ${written.length ? written.join(", ") : "nothing"}.`;
  return new Error(
    keyStored
      ? `${so} The App ${app.slug} (id ${app.id}) and its key are stored, so the next run finishes without a new App: run ${again} again`
      : `${so} The App ${app.slug} (id ${app.id}) exists at ${app.html_url} and its key is not kept anywhere else: delete the App there and run the setup again`,
  );
}

/**
 * Write the App into the host's store under the names its spec reads, in the order the app-setup
 * machine names (`host/app-setup.machine.ts`): the record of the App (`signinAppIntent`, no secret),
 * the client secret, the key, the client id, then the id. The id goes LAST: the gateway signs as the
 * id with the key, so an id is never stored before its key, and a run that stops partway leaves a
 * state the next `setup github-app --link` finishes or names.
 */
export async function storeApp(
  spec: HostSpec,
  provider: SecretsProvider,
  app: AppConversion,
  webBase = GITHUB_WEB,
): Promise<StoredApp> {
  if (!provider.set)
    throw new Error(
      `${provider.describe()} has no write path the engine owns — store the four values yourself`,
    );
  const names = appSecretNames(spec);
  const record: AppIntent = {
    phase: "exchanged",
    id: app.id,
    slug: app.slug,
    html_url: app.html_url,
    key: keyFingerprint(app.pem) ?? "",
    client_id: app.client_id,
    ...(app.owner?.login ? { owner: app.owner.login } : {}),
  };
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
        written.includes(names.privateKey),
        "`setup github-app --link`",
      );
    }
    if (mine) written.push(name);
  };
  // Each step is the write the machine names for it.
  appSetupEffects("exchanging", "exchange_ok");
  await write(appIntentName("signin"), JSON.stringify(record), false);
  appSetupEffects("exchanged", "store_key");
  await write(names.clientSecret, app.client_secret);
  await write(names.privateKey, app.pem);
  appSetupEffects("key_stored", "store_id");
  await write(names.clientId, app.client_id);
  await write(names.appId, String(app.id));
  return {
    id: app.id,
    slug: app.slug,
    owner: app.owner?.login,
    settingsUrl: app.html_url,
    installUrl: `${webBase}/apps/${encodeURIComponent(app.slug)}/installations/new`,
    stored: [names.privateKey, names.clientId, names.clientSecret, names.appId],
  };
}

/** What is left for a person, in order. */
function nextSteps(spec: HostSpec, app: StoredApp): string[] {
  return [
    `Install the App on the repositories a developer container may push to (and every repository of the fleet): ${app.installUrl}`,
    `Optional, for \`coordinator login\` in a terminal: on the App's settings page tick "Enable Device Flow" (${app.settingsUrl}). Signing in from the app in a browser needs nothing more.`,
    `Apply it to the host: orchestrator host converge --host ${spec.id}`,
  ];
}

export function renderStored(spec: HostSpec, app: StoredApp): string {
  return [
    `GitHub App \`${app.slug}\` (id ${app.id}) created${app.owner ? ` in ${app.owner}` : ""}.`,
    `Stored (names only): ${app.stored.join(", ")}`,
    "",
    "Next:",
    ...nextSteps(spec, app).map((s, i) => `  ${i + 1}. ${s}`),
  ].join("\n");
}

// ── is the App installed where the fleet needs it ─────────────────────────────

export interface InstallationReport {
  /** The App's page, where it is installed on more repositories. */
  installUrl: string;
  installed: string[];
  missing: string[];
}

/**
 * `setup github-app --check`: for every `owner/name` the fleet lists, does the
 * App hold an installation there? Signs as the App (the stored id and key) and
 * asks GitHub for each repository's installation: 200 is installed, 404 is not.
 * Reads nothing of the repositories and mints no installation token.
 */
export async function checkInstallations(
  spec: HostSpec,
  secrets: Record<string, string>,
  slugs: readonly string[],
  fetch: FetchLike,
  now: () => number = () => Date.now(),
  apiBase = "https://api.github.com",
): Promise<InstallationReport> {
  const names = appSecretNames(spec);
  const appId = secrets[names.appId];
  const key = secrets[names.privateKey];
  if (!appId || !key)
    throw new Error(
      `the App is not stored yet: ${names.appId} and ${names.privateKey} are missing — run \`orchestrator setup github-app --host ${spec.id}\` first`,
    );
  const jwt = appJwt(appId, key, Math.floor(now() / 1000));
  const call = (path: string) =>
    fetch(`${apiBase}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "factory-engine",
      },
    });
  const me = await call("/app");
  if (!me.ok)
    throw new Error(
      `GitHub did not accept the stored App key (${me.status}): the key and id in the store are not a pair GitHub knows`,
    );
  const slug = (JSON.parse(await me.text()) as { slug?: unknown }).slug;
  const report: InstallationReport = {
    installUrl: `https://github.com/apps/${typeof slug === "string" ? slug : "<app>"}/installations/new`,
    installed: [],
    missing: [],
  };
  for (const repo of slugs) {
    const res = await call(`/repos/${repo}/installation`);
    if (res.ok) report.installed.push(repo);
    else if (res.status === 404) report.missing.push(repo);
    else
      throw new Error(
        `GitHub answered ${res.status} asking whether the App is installed on ${repo}`,
      );
  }
  return report;
}

export function renderInstallations(r: InstallationReport): string {
  return [
    ...r.installed.map((s) => `installed  ${s}`),
    ...r.missing.map((s) => `missing    ${s}`),
    ...(r.missing.length
      ? [
          "",
          `Install the App on the missing ${r.missing.length === 1 ? "repository" : "repositories"}: ${r.installUrl}`,
        ]
      : []),
  ].join("\n");
}

// ── the local hand-off ────────────────────────────────────────────────────────

export interface HandoffOptions {
  spec: HostSpec;
  owner: GithubAppOwner;
  name?: string | undefined;
  /** The port to listen on; 0 (the default) takes a free one. */
  port?: number | undefined;
  /** Give up after this long without an approval. */
  timeoutMs?: number | undefined;
  /** GitHub's web address (default github.com). */
  webBase?: string | undefined;
  /** Told the link to open, once the listener is up. */
  onReady: (url: string) => void;
}

/**
 * Serve the page on this machine only, wait for GitHub to send the browser
 * back, and return the one-time code. The `state` value ties the answer to
 * this run: a request without it is refused and changes nothing.
 */
export function waitForManifestCode(o: HandoffOptions): Promise<string> {
  const state = crypto.randomBytes(16).toString("hex");
  const webBase = o.webBase ?? GITHUB_WEB;
  return new Promise<string>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      // A browser keeps its connection open; the listener must not outlive its answer.
      server.closeAllConnections();
      fn();
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: string) => {
        res.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        res.end(body);
      };
      if (req.method !== "GET") return send(405, "<p>Not allowed.</p>");
      if (url.pathname === "/") {
        const { port } = server.address() as AddressInfo;
        const manifest = buildManifest(o.spec, {
          name: o.name,
          redirectUrl: `http://127.0.0.1:${port}/callback`,
        });
        return send(
          200,
          manifestPage(manifest, newAppUrl(webBase, o.owner, state), o.owner),
        );
      }
      if (url.pathname === "/callback") {
        const code = url.searchParams.get("code") ?? "";
        const given = url.searchParams.get("state") ?? "";
        const same =
          given.length === state.length &&
          crypto.timingSafeEqual(Buffer.from(given), Buffer.from(state));
        if (!same || !code)
          return send(
            400,
            "<p>This answer does not belong to the setup that is running. Nothing was changed.</p>",
          );
        send(
          200,
          "<p>The App is created. You can close this tab and go back to the terminal.</p>",
        );
        return finish(() => resolve(code));
      }
      return send(404, "<p>Not found.</p>");
    });
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new Error(
              "nobody approved the App in time — run the setup again when you are at a browser",
            ),
          ),
        ),
      o.timeoutMs ?? 15 * 60_000,
    );
    server.on("error", (e) => finish(() => reject(e)));
    // This machine only: the page and the code never cross the network.
    server.listen(o.port ?? 0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      o.onReady(`http://127.0.0.1:${port}/`);
    });
  });
}
