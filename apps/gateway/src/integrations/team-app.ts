// The team's own OAuth app at a service, made with as little typing as the service allows. Most services register an app
// by themselves and nobody sees this. Where one does not, a manager makes it once, and what the service offers for that
// decides how much is left to do:
//
//   GitHub   makes an app from a page of ours (its manifest flow): the manager presses a button here and one there, and
//            what the app was given comes back to this server. Nobody sees a secret or types one.
//   Google   hands over what it made as a file: it is chosen here instead of typed.
//   Slack    opens its form already filled in: two values are copied from there.
//
// BETWEEN THE APP AND ITS REPOSITORIES: a made app has none yet. That is kept (`pendingInstall`), so a manager who leaves
// finds the step again from any device, for as long as it is open.
//
// WHO MAY FINISH IT. The code GitHub sends back would save somebody else's app as well as ours, so it is taken once, from
// the person who pressed the button, for the connection they pressed it at: that is the row `state` names. The app's
// private key is not kept: signing in needs its id and its secret alone.
import { authStore } from "../auth/client.ts";
import { githubSettings, podSettings } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { hex, randomBytes, sha256 } from "../shared/encoding.ts";
import { gateRepos } from "../shared/gate.ts";
import { at, list, parseJson, readJson, string } from "../shared/json.ts";
import { type Asked, IntegrationError } from "./call.ts";

/** How long choosing the repositories stays open as a step. */
const INSTALL_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** GitHub takes the code for an hour. */
const STATE_TTL_MS = 60 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 20_000;
const APP_NAME_MAX = 34;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,256}$/;
/** What an agent does with repositories: it reads them, writes code, issues and pull requests, and sees how checks went. */
const PERMISSIONS = {
  metadata: "read",
  contents: "write",
  issues: "write",
  pull_requests: "write",
  actions: "read",
  checks: "read",
  statuses: "read",
} as const;
const GOOGLE_PAGE = "https://console.cloud.google.com/auth/clients/create";

/** How the app is made at a service. */
export type Making =
  | { readonly by: "button"; readonly owners: readonly string[] }
  | { readonly by: "file" | "form"; readonly page: string };
/** Where an app that was made is given its repositories, and the team's own by name. */
export interface PendingInstall {
  readonly page: string;
  readonly projects: readonly string[];
}

/** Slack's form, filled in: the address it sends people back to, and what the app may do. */
function slackPage(redirectUri: string, scopes: readonly unknown[]): string {
  const manifest = {
    display_information: { name: "HQ" },
    features: { bot_user: { display_name: "HQ" } },
    oauth_config: { redirect_urls: [redirectUri], scopes: { bot: scopes } },
  };
  return `https://api.slack.com/apps?${new URLSearchParams({ new_app: "1", manifest_json: JSON.stringify(manifest) })}`;
}

/** The organizations that let people in here, or whose repositories do: an app of the team's belongs to one of them. */
function ownersOf(env: Env, login: string): string[] {
  const owners = new Set([
    ...githubSettings(env).orgs.map((o) => o.toLowerCase()),
    ...gateRepos(env).map((r) => r.slice(0, r.indexOf("/"))),
  ]);
  owners.delete(login.toLowerCase());
  return [...owners];
}

/** How the app is made at the service that signs people in at `issuer`, or null when it is all done by hand. */
export function makingOf(
  { env, person }: Pick<Asked, "env" | "person">,
  service: {
    readonly issuer: unknown;
    readonly scopes?: unknown;
    readonly redirectUri: string;
  },
): Making | null {
  const origin = URL.parse(string(service.issuer))?.origin;
  if (origin === new URL(githubSettings(env).url).origin)
    return { by: "button", owners: ownersOf(env, person.login) };
  if (origin === "https://accounts.google.com")
    return { by: "file", page: GOOGLE_PAGE };
  if (origin === "https://slack.com" && Array.isArray(service.scopes))
    return { by: "form", page: slackPage(service.redirectUri, service.scopes) };
  return null;
}

// Both steps are kept as a start in flight of the connected services: under a hash, for one person and one name.
const stateName = ({ server }: Asked): string => `app:${server.name}`;
const installName = ({ server }: Asked): string => `install:${server.name}`;
const installKey = (asked: Asked, clientId: string): Promise<string> =>
  sha256(`${installName(asked)}:${clientId}`);

export async function pendingInstall(
  asked: Asked,
  clientId: string,
): Promise<PendingInstall | null> {
  const page = clientId
    ? await authStore(asked.env).connections.readState(
        await installKey(asked, clientId),
        installName(asked),
      )
    : null;
  return page ? { page, projects: gateRepos(asked.env) } : null;
}

/** The app has its repositories. */
export async function forgetInstall(
  asked: Asked,
  clientId: string,
): Promise<void> {
  await authStore(asked.env).connections.takeState(
    await installKey(asked, clientId),
    installName(asked),
  );
}

/** What the manager's browser posts to GitHub to make the app there, for the way `method` of a connection. */
export async function beginTeamApp(
  asked: Asked,
  {
    connection,
    method,
    redirectUri,
  }: { connection: string; method: string; redirectUri: string },
) {
  const { env, person, server } = asked;
  const owner = asked.body.owner ?? "";
  if (typeof owner !== "string" || (owner && !OWNER_RE.test(owner)))
    throw new IntegrationError(
      400,
      "invalid_input",
      "`owner` is an organization at GitHub, or empty for your own account",
    );
  const { appOrigin } = podSettings(env);
  const state = hex(randomBytes(32));
  await authStore(env).connections.putState(
    await sha256(state),
    {
      login: person.login,
      github_id: person.github_id,
      name: stateName(asked),
      value: JSON.stringify([connection, method]),
    },
    STATE_TTL_MS,
  );
  return {
    to: `${githubSettings(env).url}${owner ? `/organizations/${owner}` : ""}/settings/apps/new?state=${state}`,
    manifest: {
      // GitHub lets the manager change it there: a name is taken once in all of GitHub.
      name: `Apps on ${new URL(appOrigin).hostname}`
        .slice(0, APP_NAME_MAX)
        .trim(),
      url: appOrigin,
      redirect_url: `${appOrigin}/account/${encodeURIComponent(server.name)}/${encodeURIComponent(connection)}/app`,
      callback_urls: [redirectUri],
      setup_url: `${appOrigin}/account/installed`,
      description:
        "The team's agents work with these repositories, each as the person who signed in.",
      public: false,
      default_permissions: PERMISSIONS,
      default_events: [],
      request_oauth_on_install: false,
    },
  };
}

/** The app GitHub made, for its code: null when it hands none over. */
async function convertManifest(api: string, code: string): Promise<unknown> {
  try {
    const response = await fetch(`${api}/app-manifests/${code}/conversions`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "gateway",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    return response.ok ? await readJson(response) : null;
  } catch {
    return null;
  }
}

/** Takes the code GitHub sent the manager back with: the app it made. Choosing its repositories is then open. */
export async function takeTeamApp(
  asked: Asked,
  connection: string,
): Promise<{ method: string; clientId: string; clientSecret: string }> {
  const { env, person, server } = asked;
  const { code, state } = asked.body;
  const over = new IntegrationError(
    410,
    "app_over",
    "that was not started here, or it is over: press the button again",
  );
  if (
    typeof code !== "string" ||
    !CODE_RE.test(code) ||
    typeof state !== "string"
  )
    throw over;
  const { connections } = authStore(env);
  const begun = await connections.takeState(
    await sha256(state),
    stateName(asked),
  );
  const [begunAt, method] = list(parseJson(begun?.value ?? ""));
  if (
    begun?.github_id !== person.github_id ||
    begunAt !== connection ||
    typeof method !== "string"
  )
    throw over;
  const { api, url } = githubSettings(env);
  const made = await convertManifest(api, code);
  const [clientId, clientSecret, slug] = [
    "client_id",
    "client_secret",
    "slug",
  ].map((name) => string(at(made, name)));
  if (!clientId || !clientSecret || !slug)
    throw new IntegrationError(
      502,
      "upstream_unavailable",
      "GitHub did not hand over the app it made: press the button again",
    );
  // GitHub gives `state` back once the app has its repositories: it only names the page to go on at.
  const next = new URLSearchParams({ state: `${server.name}/${connection}` });
  await connections.putState(
    await installKey(asked, clientId),
    {
      login: person.login,
      github_id: person.github_id,
      name: installName(asked),
      value: `${url}/apps/${encodeURIComponent(slug)}/installations/new?${next}`,
    },
    INSTALL_TTL_MS,
  );
  return { method, clientId, clientSecret };
}
