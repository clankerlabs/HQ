// The team's own OAuth app at a service (src/integrations.js), made with as little typing as the service allows. Most
// services register an app by themselves and nobody sees this. Where one does not, a manager makes it once, and what
// the service offers for that decides how much is left to do:
//
//   GitHub   makes an app from a page of ours (its manifest flow): the manager presses a button here and one there,
//            and what the app was given comes back to this server. Nobody sees a secret or types one.
//   Google   hands over what it made as a file: it is chosen here instead of typed.
//   Slack    opens its form already filled in: two values are copied from there.
//
//   POST /integrations/:name/connections/:id/app       {method, owner}: {to, manifest}: what the browser posts to GitHub.
//                                                      `owner` is an organization, or empty for the person's own account
//   POST /integrations/:name/connections/:id/app/made  {code, state}: the app is saved. 204
//   POST /integrations/:name/connections/:id/app/installed   GitHub sent the manager back from choosing repositories. 204
//
// BETWEEN THE TWO the app has no repositories yet. That is kept here (`pendingInstall`), so a manager who leaves finds the
// step again from any device, for as long as it is open.
//
// WHO MAY FINISH IT. The code GitHub sends back would save somebody else's app as well as ours, so it is taken once,
// from the person who pressed the button, for the connection they pressed it at: that is the row `state` names.
// The app's private key is not kept: signing in needs its id and its secret alone.

import { githubSettings, podSettings, sha256 } from "./auth.js";
import { isObject } from "./fields.js";
import { gateRepos } from "./github-app.js";
import { Upstream, seg } from "./integration-call.js";

/** How long choosing the repositories stays open as a step. */
const INSTALL_TTL_MS = 90 * 24 * 60 * 60_000;
/** GitHub takes the code for an hour. */
const STATE_TTL_MS = 60 * 60_000;
const NAME_MAX = 34;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,256}$/;
/** What an agent does with repositories: it reads them, writes code, issues and pull requests, and sees how checks went. */
const PERMISSIONS = Object.freeze({ metadata: "read", contents: "write", issues: "write", pull_requests: "write", actions: "read", checks: "read", statuses: "read" });
const GOOGLE_PAGE = "https://console.cloud.google.com/auth/clients/create";

const at = (issuer) => (typeof issuer === "string" && URL.canParse(issuer) ? new URL(issuer).origin : "");

/** Slack's form, filled in: the address it sends people back to, and what the app may do. */
function slackPage(redirectUri, scopes) {
  const manifest = {
    display_information: { name: "HQ" },
    features: { bot_user: { display_name: "HQ" } },
    oauth_config: { redirect_urls: [redirectUri], scopes: { bot: scopes } },
  };
  return `https://api.slack.com/apps?${new URLSearchParams({ new_app: "1", manifest_json: JSON.stringify(manifest) })}`;
}

/** The organizations that let people in here, or whose repositories do: an app of the team's belongs to one of them. */
const ownersOf = (env, login) => [...new Set([...githubSettings(env).orgs.map((o) => o.toLowerCase()), ...gateRepos(env).map((r) => r.split("/")[0])])].filter((o) => o !== login.toLowerCase());

/**
 * How the app is made at the service that signs people in at `issuer`: {by: "button", owners}, {by: "file", page},
 * {by: "form", page}, or null when it is all done by hand.
 */
export function makingOf(conn, { issuer, auth, redirectUri }) {
  const service = at(issuer);
  if (service === at(githubSettings(conn.env).url)) return { by: "button", owners: ownersOf(conn.env, conn.person.login) };
  if (service === "https://accounts.google.com") return { by: "file", page: GOOGLE_PAGE };
  if (service === "https://slack.com" && Array.isArray(auth.scopes)) return { by: "form", page: slackPage(redirectUri, auth.scopes) };
  return null;
}

const stateName = (conn) => `app:${conn.server.name}`;
const installName = (conn) => `install:${conn.server.name}`;
const installKey = (conn, clientId) => sha256(`${installName(conn)}:${clientId}`);

/** Where the team's app at GitHub is still to be given its repositories, and the team's own by name; null once it was. */
export async function pendingInstall(conn, clientId) {
  const row = clientId ? await conn.store({ op: "connect_state_read", hash: await installKey(conn, clientId), name: installName(conn) }) : null;
  return row ? { page: row.verifier, projects: gateRepos(conn.env) } : null;
}

/** It was given them. */
export const installed = async (conn, clientId) => void (await conn.store({ op: "connect_state_take", hash: await installKey(conn, clientId), name: installName(conn) }));

/** What the manager's browser posts to GitHub to make the app there, for the way `method` of a connection. */
export async function beginApp(conn, { connection, method, owner, redirectUri }) {
  if (owner !== "" && !(typeof owner === "string" && OWNER_RE.test(owner))) throw new Upstream(400, "invalid_input", "`owner` is an organization at GitHub, or empty for your own account");
  const { appOrigin } = podSettings(conn.env);
  const state = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  const { login, github_id } = conn.person;
  await conn.store({ op: "connect_state_put", hash: await sha256(state), login, github_id, name: stateName(conn), verifier: JSON.stringify([connection, method]), ttl_ms: STATE_TTL_MS });
  return {
    to: `${githubSettings(conn.env).url}${owner ? `/organizations/${owner}` : ""}/settings/apps/new?state=${state}`,
    manifest: {
      // GitHub lets the manager change it there: a name is taken once in all of GitHub.
      name: `Apps on ${new URL(appOrigin).hostname}`.slice(0, NAME_MAX).trim(),
      url: appOrigin,
      redirect_url: `${appOrigin}/account/${seg(conn.server.name)}/${seg(connection)}/app`,
      callback_urls: [redirectUri],
      setup_url: `${appOrigin}/account/installed`,
      description: "The team's agents work with these repositories, each as the person who signed in.",
      public: false,
      default_permissions: PERMISSIONS,
      default_events: [],
      request_oauth_on_install: false,
    },
  };
}

/** Takes the code GitHub sent the manager back with: {method, clientId, clientSecret}, and choosing its repositories is open. Throws an Upstream. */
export async function takeApp(conn, { connection, code, state }) {
  const over = new Upstream(410, "app_over", "that was not started here, or it is over: press the button again");
  if (typeof code !== "string" || !CODE_RE.test(code) || typeof state !== "string") throw over;
  const row = await conn.store({ op: "connect_state_take", hash: await sha256(state), name: stateName(conn) });
  const [begun, method] = row ? JSON.parse(row.verifier) : [];
  if (row?.github_id !== conn.person.github_id || begun !== connection) throw over;
  const gh = githubSettings(conn.env);
  let made;
  try {
    const res = await fetch(`${gh.api}/app-manifests/${code}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "gateway", "x-github-api-version": "2022-11-28" },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    made = res.ok ? await res.json() : null;
  } catch {
    made = null;
  }
  if (!isObject(made) || ![made.client_id, made.client_secret, made.slug].every((v) => typeof v === "string" && v)) throw new Upstream(502, "upstream_unavailable", "GitHub did not hand over the app it made: press the button again");
  // GitHub gives `state` back once the app has its repositories: it only names the page to go on at.
  const next = new URLSearchParams({ state: `${conn.server.name}/${connection}` });
  const { login, github_id } = conn.person;
  await conn.store({ op: "connect_state_put", hash: await installKey(conn, made.client_id), login, github_id, name: installName(conn), verifier: `${gh.url}/apps/${seg(made.slug)}/installations/new?${next}`, ttl_ms: INSTALL_TTL_MS });
  return { method, clientId: made.client_id, clientSecret: made.client_secret };
}
