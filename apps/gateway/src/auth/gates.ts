// The gates, asked of GitHub at sign-in: who a GitHub token belongs to, and whether that login may use this server.
//
// Who may sign in: a member of any of the organisations (GATEWAY_GITHUB_ORG), who is in the user list when there is one
// (GATEWAY_GITHUB_USERS), with push access to a gate repository (GATEWAY_GITHUB_REPOS, asked with the GitHub App).
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import type { Env } from "../shared/env.ts";
import { guestBoardsOf } from "../board/guests.ts";
import { peersAdmit } from "../peers/membership.ts";
import { at, type JsonObject, readJson, string } from "../shared/json.ts";
import { AGENT_LABEL_RE, LOGIN_RE } from "../shared/names.ts";
import { repoAccess } from "./access.ts";
import { AuthError, type Person } from "./errors.ts";
import { type GithubSettings, orgsInWords } from "./settings.ts";
import { signInRefusal, WEB_PROVIDER, type WebAdmit } from "./web-auth.ts";

const GITHUB_HEADERS = {
  accept: "application/vnd.github+json",
  "user-agent": "gateway",
  "x-github-api-version": "2022-11-28",
};

/** Sign-in mode with no usable gate admits nobody (see `githubSettings`). */
export function assertGateUsable(github: GithubSettings): void {
  if (github.gateProblem)
    throw new AuthError(503, "misconfigured", github.gateProblem);
}

/** The agent label a request names, or undefined for the person's own token. */
export function agentLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !AGENT_LABEL_RE.test(value))
    throw new AuthError(
      400,
      "bad_agent",
      "agent is a label of letters, digits, _ and -, at most 64",
    );
  return value;
}

/** A GitHub token a client handed over. */
export function githubToken(value: unknown): string {
  if (typeof value !== "string" || value.length < 4)
    throw new AuthError(400, "bad_request", "github_token is required");
  return value;
}

async function askGithub(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    throw new AuthError(
      502,
      "github_unreachable",
      `could not reach GitHub: ${messageOf(e)}`,
    );
  }
}

// Who the token belongs to, once the user list and the organisations let them in.
async function identify(
  github: GithubSettings,
  token: string,
): Promise<Person> {
  const headers = { ...GITHUB_HEADERS, authorization: `Bearer ${token}` };
  const response = await askGithub(`${github.api}/user`, { headers });
  if (response.status === 401)
    throw new AuthError(
      401,
      "github_token_invalid",
      "GitHub did not accept that token",
    );
  if (!response.ok)
    throw new AuthError(
      502,
      "github_error",
      `GitHub answered ${response.status} to GET /user`,
    );
  const user = await readJson(response);
  const login = string(at(user, "login"));
  const id = at(user, "id");
  if (!LOGIN_RE.test(login) || !Number.isInteger(id))
    throw new AuthError(502, "github_error", "GitHub returned no usable login");
  const who: Person = { login: login.toLowerCase(), github_id: Number(id) };
  if (github.users.length && !github.users.includes(who.login))
    throw new AuthError(
      403,
      "not_allowed",
      `${login} is not in this server's user list`,
      { who, because: "refused" },
    );
  if (github.orgs.length) {
    const member = await inAnyOrg(github, headers);
    if (member !== "yes") {
      throw new AuthError(
        403,
        "not_in_org",
        `${login} is not an active member of ${orgsInWords(github)} (the token needs the read:org scope)`,
        member === "no" ? { who, because: "refused" } : { who },
      );
    }
  }
  return who;
}

// "No" only when GitHub said so for every one: any status but "not a member" (404) or an answer is an outage or a token
// without the scope.
async function inAnyOrg(
  github: GithubSettings,
  headers: Record<string, string>,
): Promise<"yes" | "no" | "unanswered"> {
  let certain = true;
  for (const org of github.orgs) {
    const response = await askGithub(
      `${github.api}/user/memberships/orgs/${encodeURIComponent(org)}`,
      { headers },
    );
    if (response.ok && at(await readJson(response), "state") === "active")
      return "yes";
    if (!response.ok && response.status !== 404) certain = false;
  }
  return certain ? "no" : "unanswered";
}

export interface Admitted {
  readonly who: Person;
  readonly guest: boolean;
  readonly detail: string | null;
}

async function admitMember(
  env: Env,
  github: GithubSettings,
  token: string,
): Promise<Admitted> {
  const who = await identify(github, token);
  const access = await repoAccess(env, github, who.login);
  if (access.ok) return { who, guest: false, detail: access.detail };
  if (access.unanswered)
    throw new AuthError(
      502,
      "github_unreachable",
      access.detail ?? "GitHub did not answer",
      { who, because: "unanswered" },
    );
  throw new AuthError(
    403,
    "no_repo_access",
    `${who.login} has no push access to ${github.repos.join(" or ")} (${access.detail})`,
    { who, because: "refused" },
  );
}

/**
 * Who a GitHub token is and whether they may sign in: a member (every gate says yes), a guest (every gate is asked, one
 * DEFINITELY says no, and a setting or a peer's team gives the login at least one board), or an AuthError. A person the
 * gates admit is never a guest, and a gate that could not be asked never makes one.
 */
export async function admit(
  env: Env,
  github: GithubSettings,
  token: string,
): Promise<Admitted> {
  try {
    return await admitMember(env, github, token);
  } catch (e) {
    if (!(e instanceof AuthError) || e.because !== "refused" || !e.who) throw e;
    // A peer is asked now and the answer kept nowhere: this can run inside the Auth object, which cannot call itself. The
    // first request of the token asks again and keeps it.
    if (
      guestBoardsOf(env, e.who.login).length ||
      (await peersAdmit(env, e.who.login))
    )
      return { who: e.who, guest: true, detail: null };
    throw e;
  }
}

/**
 * Was this GitHub token issued to THIS server's OAuth client? `GET /user` answers for a token of any app the person ever
 * authorised, or a personal one, so identity alone would turn every such token into a gateway token that lives for weeks.
 * GitHub's "check a token" endpoint names the app a token belongs to; anything but this client's is refused. The device
 * and web flows never need it: their token comes out of this client's own exchange. Without the client secret the
 * question cannot be asked (set GATEWAY_GITHUB_CLIENT_SECRET to close it).
 */
export async function requireOwnClientToken(
  github: GithubSettings,
  token: string,
): Promise<void> {
  if (!github.clientId || !github.clientSecret) return;
  const response = await askGithub(
    `${github.api}/applications/${encodeURIComponent(github.clientId)}/token`,
    {
      method: "POST",
      headers: {
        ...GITHUB_HEADERS,
        authorization: `Basic ${btoa(`${github.clientId}:${github.clientSecret}`)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ access_token: token }),
    },
  );
  // 404 and 422: GitHub knows no such token for this app (another app's, revoked, or not a token).
  const known = response.status !== 404 && response.status !== 422;
  if (known && !response.ok)
    throw new AuthError(
      502,
      "github_error",
      `GitHub answered ${response.status} checking which app issued the token (is GATEWAY_GITHUB_CLIENT_SECRET this client's?)`,
    );
  if (
    !known ||
    at(await readJson(response), "app", "client_id") !== github.clientId
  ) {
    throw new AuthError(
      403,
      "github_token_foreign",
      "that GitHub token was not issued to this server's sign-in app; sign in with `hq login` (the device flow)",
    );
  }
}

/** A form POST to github.com (the device flow's two endpoints), answered as JSON. */
export async function githubForm(
  github: GithubSettings,
  path: string,
  form: Record<string, string>,
): Promise<JsonObject> {
  const response = await askGithub(`${github.url}${path}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "gateway",
    },
    body: new URLSearchParams(form).toString(),
  });
  if (!response.ok)
    throw new AuthError(
      502,
      "github_error",
      `GitHub answered ${response.status} to ${path}`,
    );
  const body = await readJson(response);
  return isObject(body) ? body : {};
}

/**
 * The gates at Better Auth's boundary (src/auth/web-auth.ts): the GitHub token it holds goes through the same decision as
 * a token's exchange. Anything short of a clear yes refuses.
 */
export function webAdmit(env: Env, github: GithubSettings): WebAdmit {
  return async ({ provider, githubUserId, accessToken }) => {
    if (provider !== WEB_PROVIDER)
      throw signInRefusal("only GitHub signs in here");
    if (!accessToken) throw signInRefusal("no GitHub token to check");
    if (github.gateProblem) throw signInRefusal(github.gateProblem);
    let admitted: Admitted;
    try {
      admitted = await admit(env, github, accessToken);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      throw signInRefusal(
        e.because === "unanswered"
          ? `GitHub could not be asked: ${e.message}`
          : e.message,
        e.who?.login,
      );
    }
    if (githubUserId !== null && githubUserId !== admitted.who.github_id)
      throw signInRefusal(
        "the GitHub token is another person's",
        admitted.who.login,
      );
  };
}
