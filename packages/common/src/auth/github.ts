/**
 * GitHub identity, read with a person's own token: the organisations they belong to, the
 * account behind a login, whether they administer an organisation. The ONE network seam is
 * the `fetch` passed in, so a product's tests replace it and nothing here reaches
 * api.github.com. Every URL is this module's own constant base plus a path it builds,
 * never caller-chosen.
 */
export const GITHUB_API = "https://api.github.com";

export interface GithubOrgRef {
  /** The immutable numeric id: what a grant is made against. */
  id: number;
  /** The current login, for display. */
  login: string;
}

export interface GithubAccount {
  id: number;
  login: string;
  type: "User" | "Organization";
}

export type GithubOrgAdminCheck =
  | { ok: true; orgId: number; login: string }
  | { ok: false; reason: "not_admin" | "unverifiable" };

export class GithubHttpError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`GitHub ${path} -> ${status}`);
  }
}

const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface GithubApiOptions {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Sent as `User-Agent` (GitHub requires one). */
  userAgent?: string;
  timeoutMs?: number;
  warn?: (line: string) => void;
}

/** The numeric GitHub user id a Better Auth account id holds, when it is one. */
export function githubUserIdFrom(
  accountId: string | null | undefined,
): number | null {
  if (typeof accountId !== "string" || !/^\d{1,18}$/.test(accountId))
    return null;
  const n = Number(accountId);
  return Number.isSafeInteger(n) ? n : null;
}

export function githubApi(opts: GithubApiOptions = {}) {
  const fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const timeoutMs = opts.timeoutMs ?? 5000;
  const userAgent = opts.userAgent ?? "hq-common";

  async function get(path: string, token: string | null): Promise<unknown> {
    const res = await fetchImpl(`${GITHUB_API}${path}`, {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new GithubHttpError(path, res.status);
    return res.json();
  }

  return {
    /** The user's orgs (id AND login) and the user's login. Throws on any failure (never partial). */
    async fetchGithubOrgsAndLogin(
      token: string,
    ): Promise<{ login: string; orgs: GithubOrgRef[] }> {
      const user = (await get("/user", token)) as { login?: string };
      const orgs: GithubOrgRef[] = [];
      for (let page = 1; page <= 5; page++) {
        const batch = (await get(
          `/user/orgs?per_page=100&page=${page}`,
          token,
        )) as { login?: string; id?: number }[];
        for (const o of batch)
          if (typeof o.id === "number" && Number.isSafeInteger(o.id))
            orgs.push({ id: o.id, login: o.login ?? "" });
        if (batch.length < 100) break;
      }
      return { login: user.login ?? "", orgs };
    },

    /** The account GitHub holds under a login (people and organisations alike, with `type`). Never throws. */
    async fetchGithubAccount(
      login: string,
      token: string | null = null,
    ): Promise<
      | { ok: true; account: GithubAccount }
      | { ok: false; reason: "not_found" | "unverifiable" }
    > {
      if (!GITHUB_LOGIN_RE.test(login))
        return { ok: false, reason: "not_found" };
      try {
        const body = (await get(
          `/users/${encodeURIComponent(login)}`,
          token,
        )) as { id?: number; login?: string; type?: string };
        if (
          typeof body.id !== "number" ||
          !Number.isSafeInteger(body.id) ||
          (body.type !== "User" && body.type !== "Organization")
        )
          return { ok: false, reason: "not_found" };
        return {
          ok: true,
          account: { id: body.id, login: body.login || login, type: body.type },
        };
      } catch (err) {
        if (err instanceof GithubHttpError && err.status === 404)
          return { ok: false, reason: "not_found" };
        warn(
          `[github] account lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { ok: false, reason: "unverifiable" };
      }
    },

    /**
     * Does the holder of `token` ADMINISTER `org`, with an ACTIVE membership? (`read:org`
     * is needed.) `not_admin` is GitHub's answer (a 403/404 lands here too: not a member,
     * or the org restricts this app); `unverifiable` means GitHub could not be asked.
     */
    async verifyGithubOrgAdmin(
      token: string,
      org: string,
    ): Promise<GithubOrgAdminCheck> {
      try {
        const m = (await get(
          `/user/memberships/orgs/${encodeURIComponent(org)}`,
          token,
        )) as {
          state?: string;
          role?: string;
          organization?: { id?: number; login?: string };
        };
        const id = m.organization?.id;
        if (
          m.state === "active" &&
          m.role === "admin" &&
          typeof id === "number" &&
          Number.isSafeInteger(id)
        )
          return { ok: true, orgId: id, login: m.organization?.login || org };
        return { ok: false, reason: "not_admin" };
      } catch (err) {
        if (
          err instanceof GithubHttpError &&
          (err.status === 401 || err.status === 403 || err.status === 404)
        )
          return { ok: false, reason: "not_admin" };
        warn(
          `[github] org admin check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { ok: false, reason: "unverifiable" };
      }
    },
  };
}

export type GithubApi = ReturnType<typeof githubApi>;
