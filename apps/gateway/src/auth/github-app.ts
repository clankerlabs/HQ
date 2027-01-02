// The GitHub App: gateway's only GitHub credential, and optional.
//
// With an App configured (GATEWAY_GITHUB_APP_ID + GATEWAY_GITHUB_APP_KEY),
// gateway can
//   - gate sign-in on push access to named repositories
//     (GATEWAY_GITHUB_REPOS), asked of GitHub with the App's token:
//     GET /repos/{owner}/{repo}/collaborators/{login}/permission, and
//   - broker short-lived installation tokens to pods (src/broker/routes.ts).
// No person's GitHub token is ever kept: the App asks on everyone's behalf.
//
// Tokens are installation tokens for ONE repository with an explicit
// permission set (SCOPES), minted with an RS256 JWT and cached until five
// minutes before they expire. GitHub hands out the key as PKCS#1, which
// WebCrypto does not import, so it is wrapped into PKCS#8 first.

import { messageOf } from "@clankerlabs/common/core/values";
import type { Settings } from "../shared/env.ts";
import { base64url, concat, unbase64, utf8 } from "../shared/encoding.ts";
import { isRepo } from "../shared/gate.ts";
import { at, list, readJson, string } from "../shared/json.ts";

type Permissions = Readonly<Record<string, "read" | "write">>;

// The git scope can push code but not a workflow file: a token that could write `.github/workflows`
// would let a pod (or anything holding its capability) run its own code with the repository's CI
// and deploy secrets, so no scope here holds the `workflows` permission.
export const SCOPES = {
  git: { contents: "write" },
  actions: { actions: "write", metadata: "read" },
  issues: { issues: "write", metadata: "read" },
} as const satisfies Record<string, Permissions>;
export type Scope = keyof typeof SCOPES;
export const isScope = (scope: string): scope is Scope =>
  Object.hasOwn(SCOPES, scope);
export const DEFAULT_SCOPE: Scope = "git";
// What the App's own lookups ask for -- who an account id is, what a login may
// do on a repository -- so they never depend on the write permissions the
// installation may not hold: GitHub answers 422 to a token request for a
// permission the installation lacks.
const LOOKUP: Permissions = { metadata: "read" };
// What a git credential falls back to when the installation lacks the write
// permissions: a pod can still clone and pull, and a push is refused by GitHub.
const GIT_READ: Permissions = { contents: "read", metadata: "read" };

// ---- the key ---------------------------------------------------------------------

function derLength(n: number) {
  if (n < 0x80) return Uint8Array.of(n);
  const out: number[] = [];
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | out.length, ...out);
}
function der(tag: number, body: Uint8Array) {
  const len = derLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}
// AlgorithmIdentifier for rsaEncryption with NULL parameters.
const RSA_ALGORITHM = Uint8Array.of(
  0x30,
  0x0d,
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x01,
  0x01,
  0x05,
  0x00,
);

function importAppKey(pem: string): Promise<CryptoKey> {
  const m =
    /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]+?)-----END \1-----/.exec(
      pem.replace(/\\n/g, "\n"),
    );
  if (!m?.[2])
    throw new Error("GATEWAY_GITHUB_APP_KEY is not a PEM private key");
  const raw = unbase64(m[2].replace(/\s+/g, ""));
  const pkcs8 =
    m[1] === "RSA PRIVATE KEY"
      ? der(
          0x30,
          concat(der(0x02, Uint8Array.of(0)), RSA_ALGORITHM, der(0x04, raw)),
        )
      : raw;
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function appJwt(key: CryptoKey, appId: string, nowSeconds: number) {
  const head = base64url(utf8(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = base64url(
    utf8(
      JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: appId,
      }),
    ),
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    utf8(`${head}.${claims}`),
  );
  return `${head}.${claims}.${base64url(sig)}`;
}

// ---- the App ---------------------------------------------------------------------

export class AppError extends Error {
  readonly status: number;
  /** What GitHub answered, when that is what went wrong. */
  readonly githubStatus: number | undefined;
  constructor(status: number, detail: string, githubStatus?: number) {
    super(detail);
    this.name = "AppError";
    this.status = status;
    this.githubStatus = githubStatus;
  }
}

/** What a login may do on a repository. `unanswered`: GitHub could not be asked, which says nothing about the person. */
interface RepoAccess {
  readonly read: boolean;
  readonly write: boolean;
  readonly unanswered?: true;
  readonly detail: string;
}

/**
 * Whether a login is in an organisation or a team. `unanswered`: GitHub could not be asked; `skipped`: this App cannot
 * ask at all (it is not installed there, or lacks the permission). Neither says anything about the person.
 */
interface Membership {
  readonly member: boolean;
  readonly unanswered?: true;
  readonly skipped?: true;
  readonly detail: string;
}

/** Whether a login passes a gate; `unanswered` as above. */
export interface GateAnswer {
  readonly ok: boolean;
  readonly unanswered?: boolean;
  readonly detail: string | null;
}

interface KeptToken {
  readonly token: string;
  readonly expiresAt: number;
}

/** A token for an organisation, or why this App has none there. */
type OrgToken =
  | { token: string }
  | { missing: "installation" | "permission"; detail: string };

const RENEW_BEFORE_MS = 5 * 60_000;
/** How many people of a team GitHub lists at once. */
const TEAM_PAGE = 100;
const live = (kept: KeptToken | undefined): string | null =>
  kept && kept.expiresAt - Date.now() > RENEW_BEFORE_MS ? kept.token : null;

/** Keeps a token, and forgets those that expired: a repository asked about once does not stay for the isolate's life. */
function keep(
  tokens: Map<string, KeptToken>,
  name: string,
  token: KeptToken,
): string {
  const now = Date.now();
  for (const [k, v] of tokens) if (v.expiresAt <= now) tokens.delete(k);
  tokens.set(name, token);
  return token.token;
}

export type GithubApp = ReturnType<typeof createApp>;

// One per isolate: the imported key, installation ids and live tokens are cached.
let cached: { id: string; app: GithubApp } | null = null;

export function githubApp(env: Settings): GithubApp | null {
  const appId = env.GATEWAY_GITHUB_APP_ID;
  const pem = env.GATEWAY_GITHUB_APP_KEY;
  if (!appId || !pem) return null;
  const api = (env.GATEWAY_GITHUB_API || "https://api.github.com").replace(
    /\/+$/,
    "",
  );
  // The key's own text is part of what is cached: a rotated key of the same length is another App.
  const id = `${appId}\n${api}\n${pem}`;
  if (cached?.id !== id) cached = { id, app: createApp(appId, pem, api) };
  return cached.app;
}

function createApp(appId: string, pem: string, api: string) {
  let key: Promise<CryptoKey> | undefined;
  const installations = new Map<string, number>();
  const tokens = new Map<string, KeptToken>();

  async function call(
    path: string,
    token: string,
    body?: object,
  ): Promise<Response> {
    try {
      return await fetch(api + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "gateway",
          "x-github-api-version": "2022-11-28",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new AppError(502, `could not reach GitHub: ${messageOf(e)}`);
    }
  }

  /** Whether a 403 is GitHub's rate or abuse limit (its headers and its words say so), not a refused permission. */
  async function limited(response: Response) {
    if (
      response.headers.get("retry-after") !== null ||
      response.headers.get("x-ratelimit-remaining") === "0"
    )
      return true;
    const text = await response
      .clone()
      .text()
      .catch(() => "");
    return /rate limit|abuse/i.test(text);
  }

  /** A 2xx answer's JSON: a page that is not JSON (a proxy's error) is GitHub not answering, not a crash. */
  async function json(response: Response): Promise<unknown> {
    const body = await readJson(response);
    if (body === null)
      throw new AppError(
        502,
        `GitHub answered ${response.status} with something that is not JSON`,
      );
    return body;
  }

  async function installationId(
    response: Response,
    where: string,
  ): Promise<number> {
    const id = at(await json(response), "id");
    if (typeof id !== "number")
      throw new AppError(502, `GitHub named no installation on ${where}`);
    return id;
  }

  async function installationToken(
    response: Response,
    where: string,
  ): Promise<KeptToken> {
    const body = await json(response);
    const token = string(at(body, "token"));
    const expiresAt = Date.parse(string(at(body, "expires_at")));
    if (!token || Number.isNaN(expiresAt))
      throw new AppError(502, `GitHub returned no token for ${where}`);
    return { token, expiresAt };
  }

  async function jwt(): Promise<string> {
    key ??= importAppKey(pem).catch((e: unknown) => {
      key = undefined;
      throw e;
    });
    return appJwt(await key, appId, Math.floor(Date.now() / 1000));
  }

  // An installation token for one repository and a permission set, cached
  // until five minutes before it expires.
  async function mint(
    repo: string,
    name: string,
    permissions: Permissions,
  ): Promise<string> {
    const cacheKey = `${repo} ${name}`;
    const kept = live(tokens.get(cacheKey));
    if (kept) return kept;
    const bearer = await jwt();
    let installation = installations.get(repo);
    if (installation === undefined) {
      const response = await call(`/repos/${repo}/installation`, bearer);
      if (response.status === 404)
        throw new AppError(502, `the GitHub App is not installed on ${repo}`);
      if (response.status === 401)
        throw new AppError(
          502,
          "GitHub rejected the App's credentials (check GATEWAY_GITHUB_APP_ID and _KEY, and the clock)",
        );
      if (!response.ok)
        throw new AppError(
          502,
          `GitHub answered ${response.status} looking up the App's installation on ${repo}`,
        );
      installation = await installationId(response, repo);
      installations.set(repo, installation);
    }
    const response = await call(
      `/app/installations/${installation}/access_tokens`,
      bearer,
      { repositories: [repo.split("/")[1]], permissions },
    );
    if (!response.ok) {
      installations.delete(repo);
      throw new AppError(
        502,
        `GitHub answered ${response.status} minting a token for ${repo}`,
        response.status,
      );
    }
    return keep(tokens, cacheKey, await installationToken(response, repo));
  }

  // An installation token for one repository and scope.
  async function token(
    repository: string,
    scope: string = DEFAULT_SCOPE,
  ): Promise<string> {
    const repo = repository.toLowerCase();
    if (!isRepo(repo))
      throw new AppError(400, `${repo} is not a GitHub owner/name`);
    if (!isScope(scope))
      throw new AppError(
        400,
        `scope must be one of ${Object.keys(SCOPES).join(", ")}`,
      );
    try {
      return await mint(repo, scope, SCOPES[scope]);
    } catch (e) {
      // The installation lacks a write permission the git scope asks for:
      // hand out a read token, so a pod can still clone and pull.
      if (
        scope === DEFAULT_SCOPE &&
        e instanceof AppError &&
        e.githubStatus === 422
      )
        return mint(repo, `${scope}-read`, GIT_READ);
      throw e;
    }
  }

  // A token for the App's own lookups: the least GitHub allows.
  const lookupToken = (repo: string) =>
    mint(repo.toLowerCase(), "lookup", LOOKUP);

  // What a login may do on a repository, asked with the App's own token.
  // `unanswered` means GitHub could not be asked; that says nothing about the person.
  async function access(repo: string, login: string): Promise<RepoAccess> {
    let token: string;
    try {
      token = await lookupToken(repo);
    } catch (e) {
      return {
        read: false,
        write: false,
        unanswered: true,
        detail: messageOf(e),
      };
    }
    const response = await call(
      `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
      token,
    );
    if (response.status === 404)
      return {
        read: false,
        write: false,
        detail: `${login} is not a collaborator on ${repo}`,
      };
    if (!response.ok)
      return {
        read: false,
        write: false,
        unanswered: true,
        detail: `GitHub answered ${response.status} to the permission lookup`,
      };
    const body = await readJson(response);
    if (body === null)
      return {
        read: false,
        write: false,
        unanswered: true,
        detail:
          "GitHub answered the permission lookup with something that is not JSON",
      };
    const permission = string(at(body, "permission")) || "none";
    const role = string(at(body, "role_name")) || permission;
    const write =
      ["admin", "maintain", "write"].includes(permission) ||
      ["admin", "maintain", "write"].includes(role);
    return {
      read: write || permission !== "none",
      write,
      detail: `${login} holds ${role} on ${repo}`,
    };
  }

  // The login behind a GitHub account id, asked with an installation token
  // for one of the App's repositories. `null` when GitHub has no such
  // account; throws AppError when GitHub could not be asked.
  async function login(githubId: number, repo: string): Promise<string | null> {
    const token = await lookupToken(repo);
    const response = await call(`/user/${githubId}`, token);
    if (response.status === 404) return null;
    if (!response.ok)
      throw new AppError(
        502,
        `GitHub answered ${response.status} looking up account ${githubId}`,
      );
    const body = await json(response);
    return at(body, "id") === githubId
      ? string(at(body, "login")) || null
      : null;
  }

  // Is `login` an active member of an ORGANISATION, asked with the App's own token (never the
  // person's: it is not kept)? The App must be installed on the organisation with the Members
  // permission (read). `skipped` means the question cannot be asked of this App at all (not
  // installed there, or without that permission): that says nothing about the person.
  // `unanswered` means GitHub could not be asked.
  const orgInstallations = new Map<string, number>();
  const orgTokens = new Map<string, KeptToken>();
  async function orgToken(org: string): Promise<OrgToken> {
    const kept = live(orgTokens.get(org));
    if (kept) return { token: kept };
    const bearer = await jwt();
    let installation = orgInstallations.get(org);
    if (installation === undefined) {
      const response = await call(
        `/orgs/${encodeURIComponent(org)}/installation`,
        bearer,
      );
      if (response.status === 404)
        return {
          missing: "installation",
          detail: `the GitHub App is not installed on ${org}`,
        };
      if (!response.ok)
        throw new AppError(
          502,
          `GitHub answered ${response.status} looking up the App's installation on ${org}`,
        );
      installation = await installationId(response, org);
      orgInstallations.set(org, installation);
    }
    const response = await call(
      `/app/installations/${installation}/access_tokens`,
      bearer,
      { permissions: { members: "read" } },
    );
    if (response.ok)
      return {
        token: keep(orgTokens, org, await installationToken(response, org)),
      };
    orgInstallations.delete(org);
    // A 403 is also GitHub rate-limiting or blocking the App: that is GitHub not answering, not an App without the
    // permission, and a person who left the organisation must not pass the gate while it does.
    if (response.status === 403 && (await limited(response)))
      throw new AppError(
        502,
        `GitHub is limiting the App's requests (${response.status}) minting a token for ${org}`,
      );
    if (response.status === 422 || response.status === 403)
      return {
        missing: "permission",
        detail: `the GitHub App on ${org} does not hold the Members permission`,
      };
    throw new AppError(
      502,
      `GitHub answered ${response.status} minting a token for ${org}`,
    );
  }
  async function orgMember(org: string, login: string): Promise<Membership> {
    let token: OrgToken;
    try {
      token = await orgToken(org.toLowerCase());
    } catch (e) {
      return { member: false, unanswered: true, detail: messageOf(e) };
    }
    if ("missing" in token)
      return { member: false, skipped: true, detail: token.detail };
    const response = await call(
      `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
      token.token,
    );
    if (response.status === 404)
      return { member: false, detail: `${login} is not a member of ${org}` };
    if (!response.ok)
      return {
        member: false,
        unanswered: true,
        detail: `GitHub answered ${response.status} to the membership lookup`,
      };
    const body = await readJson(response);
    if (body === null)
      return {
        member: false,
        unanswered: true,
        detail:
          "GitHub answered the membership lookup with something that is not JSON",
      };
    const state = string(at(body, "state"));
    return {
      member: state === "active",
      detail: `${login} is ${state || "not a member"} in ${org}`,
    };
  }

  // Is `login` an active member of a TEAM of an organisation? The same App token as the organisation
  // question (the "Members: read" permission of the organisation covers teams too). The answer is
  // `member` (true or false) or `unanswered`, with `detail` saying why: GitHub unreachable or limiting
  // the App, and, never as "not a member", an App that is not installed on the organisation, that lacks
  // "Members: read", or a team GitHub cannot show it (a 404 on the membership alone is a person who is not in
  // the team, so the team itself is asked for before that is believed).
  const needsMembers = (org: string) =>
    `the GitHub App needs the "Members: read" permission for the ${org} organisation (an owner of ${org} accepts it on the App's installation)`;
  async function teamMember(
    org: string,
    slug: string,
    login: string,
  ): Promise<Membership> {
    try {
      return await askTeam(org.toLowerCase(), slug.toLowerCase(), login);
    } catch (e) {
      // GitHub could not be reached (or answered with something that is no answer): that says nothing about the person.
      return { member: false, unanswered: true, detail: messageOf(e) };
    }
  }
  async function askTeam(
    org: string,
    slug: string,
    login: string,
  ): Promise<Membership> {
    const team = `${org}/${slug}`;
    const token = await orgToken(org);
    if ("missing" in token) {
      const why =
        token.missing === "installation"
          ? `the GitHub App is not installed on ${org}; install it there with the "Members: read" permission`
          : needsMembers(org);
      return {
        member: false,
        unanswered: true,
        detail: `cannot read the ${team} team: ${why}`,
      };
    }
    const base = `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}`;
    const response = await call(
      `${base}/memberships/${encodeURIComponent(login)}`,
      token.token,
    );
    if (response.status === 403) {
      if (await limited(response))
        return {
          member: false,
          unanswered: true,
          detail: `GitHub is limiting the App's requests (${response.status}) reading the ${team} team`,
        };
      orgTokens.delete(org);
      return {
        member: false,
        unanswered: true,
        detail: `GitHub refused the App the ${team} team (${response.status}): ${needsMembers(org)}`,
      };
    }
    if (response.status === 404) {
      const asked = await call(base, token.token);
      if (asked.ok)
        return { member: false, detail: `${login} is not in the ${team} team` };
      if (asked.status === 404 || asked.status === 403) {
        orgTokens.delete(org);
        return {
          member: false,
          unanswered: true,
          detail: `GitHub does not show the App the ${team} team (${asked.status}): check the team's name, and that ${needsMembers(org)}`,
        };
      }
      return {
        member: false,
        unanswered: true,
        detail: `GitHub answered ${asked.status} looking up the ${team} team`,
      };
    }
    if (!response.ok)
      return {
        member: false,
        unanswered: true,
        detail: `GitHub answered ${response.status} to the team membership lookup`,
      };
    const body = await readJson(response);
    if (body === null)
      return {
        member: false,
        unanswered: true,
        detail:
          "GitHub answered the team membership lookup with something that is not JSON",
      };
    const state = string(at(body, "state"));
    return {
      member: state === "active",
      detail: `${login} is ${state || "not a member"} in the ${team} team`,
    };
  }

  /** The teams of an organisation `login` is in. None when the App cannot read them: there is nothing to choose from then. */
  async function teamsOf(
    org: string,
    login: string,
  ): Promise<{ key: string; name: string }[]> {
    const token = await orgToken(org);
    if ("missing" in token) return [];
    const response = await call("/graphql", token.token, {
      query:
        "query($org:String!,$login:String!){organization(login:$org){teams(first:100,userLogins:[$login],orderBy:{field:NAME,direction:ASC}){nodes{slug name}}}}",
      variables: { org, login },
    });
    if (!response.ok)
      throw new AppError(
        502,
        `GitHub answered ${response.status} listing the teams of ${org}`,
      );
    const nodes = at(
      await json(response),
      "data",
      "organization",
      "teams",
      "nodes",
    );
    return list(nodes).map((team) => ({
      key: `${org}/${string(at(team, "slug"))}`,
      name: string(at(team, "name")),
    }));
  }

  /** The logins in a team, or null when GitHub does not say. */
  async function teamPeople(
    org: string,
    slug: string,
  ): Promise<string[] | null> {
    const token = await orgToken(org);
    if ("missing" in token) return null;
    const people: string[] = [];
    for (let page = 1; ; page += 1) {
      const response = await call(
        `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/members?per_page=${TEAM_PAGE}&page=${page}`,
        token.token,
      );
      if (!response.ok) return null;
      const members = list(await readJson(response));
      people.push(...members.map((m) => string(at(m, "login"))));
      if (members.length < TEAM_PAGE) return people;
    }
  }

  return {
    token,
    access,
    login,
    orgMember,
    teamMember,
    teamsOf,
    teamPeople,
  };
}

// Does `login` hold write access to the gate repositories: at least one
// (`any`, the default) or every one (`all`)?
export async function repoGate(
  app: Pick<GithubApp, "access">,
  repos: readonly string[],
  login: string,
  mode: "any" | "all" = "any",
): Promise<GateAnswer> {
  const seen: RepoAccess[] = [];
  for (const repo of repos) {
    const access = await app.access(repo, login);
    // An unanswered question is not a refusal: it is reported as such.
    if (mode === "all" && !access.write)
      return {
        ok: false,
        unanswered: !!access.unanswered,
        detail: access.detail,
      };
    if (mode === "any" && access.write)
      return { ok: true, detail: access.detail };
    seen.push(access);
  }
  if (mode === "all" && seen[0]) return { ok: true, detail: seen[0].detail };
  const unanswered = seen.find((a) => a.unanswered);
  return {
    ok: false,
    unanswered: !!unanswered,
    detail: (unanswered ?? seen[0])?.detail ?? "no repositories configured",
  };
}
