import type { ResolvedManifest } from "../schema/resolved.js";
import { GITHUB_LOGIN_PATTERN } from "../schema/refs.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import type { OrgTokenSource } from "./org-token.js";

/**
 * WHO is provisioning, and whether they may: the target user, the SSH key
 * source login and the check that the actor belongs to the allowed
 * organisation.
 *
 * The actor is the identity that authorised the run — `--user` from the
 * caller, else `GITHUB_ACTOR` — and it is what every per-user thing is keyed
 * on: the compose project, the hostnames, the Tailscale device, the SSH key
 * source (`https://github.com/<login>.keys`), the git identity.
 *
 * Authorisation is the manifest's `access.github`:
 *   - `users`: an explicit allow-list; needs no credential at all.
 *   - `org`: membership via the GitHub API, read with the host's GitHub App
 *     (`org-token.ts`): an installation token on the org with `members: read`,
 *     minted per check. The workflow's own `GITHUB_TOKEN` cannot read org
 *     membership, and no person's token is involved.
 *   - neither block: whoever the caller repo's `workflow_dispatch` admitted.
 * With both, `users` is consulted first (no network); a login on neither
 * list is refused with the HTTP status the API gave, so a revoked PAT reads
 * as a 401, not as "not a member".
 *
 * OFFBOARDING: `container teardown|purge
 * --user <target> --by <dispatcher>` removes SOMEONE ELSE's container. The
 * target is not authorised (they may have just left the org — that is the
 * point); the DISPATCHER must be an ADMIN of `access.github.org`, checked
 * through the memberships endpoint (the one that returns the role) with
 * the same host token. A manifest with no `org` has no notion of an owner,
 * so it cannot offboard anyone: the member tears their own container down.
 */
export const GITHUB_API = "https://api.github.com";

export function resolveActor(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const login = explicit ?? env.GITHUB_ACTOR;
  if (!login)
    throw new Error(
      "no actor: pass --user <login> or run under GitHub Actions (GITHUB_ACTOR)",
    );
  if (!GITHUB_LOGIN_PATTERN.test(login))
    throw new Error(`\`${login}\` is not a GitHub login`);
  return login;
}

export interface ActorIdentity {
  login: string;
  /** `access.ssh.users.<login>.sshid`, default the login (legacy `SSHID_USERNAME` fallback). */
  sshidUsername: string;
  gitUserName: string;
  gitUserEmail: string;
  /** `repo.url`, else the calling repository (`GITHUB_SERVER_URL`/`GITHUB_REPOSITORY`). */
  repoUrl: string;
}

export function actorIdentity(
  manifest: ResolvedManifest,
  login: string,
  env: NodeJS.ProcessEnv,
): ActorIdentity {
  const override = manifest.access.ssh.users?.[login]?.sshid;
  let repoUrl = manifest.repo.url;
  if (!repoUrl) {
    if (!env.GITHUB_REPOSITORY)
      throw new Error(
        "repo.url is unset and GITHUB_REPOSITORY is not in the environment — nothing names the repository to clone",
      );
    repoUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}`;
  }
  return {
    login,
    sshidUsername: override ?? login,
    gitUserName: manifest.env.git.userName ?? login,
    gitUserEmail:
      manifest.env.git.userEmail ?? `${login}@users.noreply.github.com`,
    repoUrl,
  };
}

export type AuthorisedVia = "workflow_dispatch" | "users" | "org";

/** The `access.github` block a manifest or a fleet entry carries. */
export type GithubAccess =
  | { org?: string | undefined; users?: string[] | undefined }
  | undefined;

export async function authorizeActor(
  manifest: ResolvedManifest,
  login: string,
  c: {
    fetch: FetchLike;
    /** Mints the org-membership token; called only for `org`. */
    orgToken: OrgTokenSource;
    log?: (line: string) => void;
  },
): Promise<AuthorisedVia> {
  return authorizeAccess(manifest.access.github, login, c);
}

/**
 * The check itself, over one `access.github` block — a container member's
 * manifest or a WORKSPACE entry's fleet `access` (a workspace is
 * cloned with the pod's credential, so the entry's `access` still says who
 * may hold it). The messages are what `isDefinitiveDenial` matches.
 *
 * The membership call is made with `redirect: "manual"`: GitHub answers a
 * requester who is not a member of the org (or whose App lacks
 * `members: read`) with a 302 to the public-members endpoint, whose 404 would
 * otherwise read as a verdict on the LOGIN. Only a 204/404 seen by a
 * requester who is a member is a verdict; a 302 is a token problem and
 * throws with its own status.
 */
export async function authorizeAccess(
  gh: GithubAccess,
  login: string,
  c: {
    fetch: FetchLike;
    orgToken: OrgTokenSource;
    log?: (line: string) => void;
  },
): Promise<AuthorisedVia> {
  const log = c.log ?? (() => {});
  if (!gh) {
    log(
      `actor ${login}: no access.github block — admitted by the caller's workflow_dispatch`,
    );
    return "workflow_dispatch";
  }
  if (gh.users?.includes(login)) {
    log(`actor ${login}: on access.github.users`);
    return "users";
  }
  if (gh.org) {
    const token = await c.orgToken(gh.org);
    const res = await c.fetch(
      `${GITHUB_API}/orgs/${encodeURIComponent(gh.org)}/members/${encodeURIComponent(login)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
        },
        redirect: "manual",
      },
    );
    if (res.status === 204) {
      log(`actor ${login}: member of ${gh.org}`);
      return "org";
    }
    if (res.status === 302)
      throw new Error(
        `actor ${login}: the GitHub App cannot see ${gh.org}'s membership (HTTP 302 — the App is not installed on ${gh.org}, or lacks Organization "Members: read"); not a verdict on ${login}`,
      );
    throw new Error(
      `actor ${login} is not a member of the ${gh.org} org (HTTP ${res.status})`,
    );
  }
  throw new Error(
    `actor ${login} is not on access.github.users [${(gh.users ?? []).join(", ")}]`,
  );
}

/**
 * May `login` remove another member's container? Only an org admin (owner)
 * of `access.github.org`; every other shape is refused by name.
 */
export async function authorizeOffboarder(
  manifest: ResolvedManifest,
  login: string,
  target: string,
  c: {
    fetch: FetchLike;
    orgToken: OrgTokenSource;
    log?: (line: string) => void;
  },
): Promise<void> {
  return authorizeOffboarderFor(manifest.access.github, login, target, c);
}

/** The offboarding check over one `access.github` block (a member's manifest, a workspace entry's fleet `access`). */
export async function authorizeOffboarderFor(
  gh: GithubAccess,
  login: string,
  target: string,
  c: {
    fetch: FetchLike;
    orgToken: OrgTokenSource;
    log?: (line: string) => void;
  },
): Promise<void> {
  const log = c.log ?? (() => {});
  const org = gh?.org;
  if (!org)
    throw new Error(
      `offboarding ${target} by ${login}: the manifest has no access.github.org, so nobody is its owner — only ${target} can remove their own container`,
    );
  const token = await c.orgToken(org);
  const res = await c.fetch(
    `${GITHUB_API}/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
    },
  );
  if (res.status !== 200)
    throw new Error(
      `offboarding ${target}: ${login} is not a member of ${org} (HTTP ${res.status})`,
    );
  let body: { role?: string; state?: string } = {};
  try {
    body = JSON.parse(await res.text()) as { role?: string; state?: string };
  } catch {
    body = {};
  }
  if (body.state !== "active" || body.role !== "admin")
    throw new Error(
      `offboarding ${target}: ${login} is a ${body.role ?? "?"} (${body.state ?? "?"}) of ${org}, not an admin — only an org owner may remove another member's container`,
    );
  log(`offboarding ${target}: dispatched by ${login}, admin of ${org}`);
}
