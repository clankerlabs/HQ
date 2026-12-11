/**
 * The organisation-listing endpoint (`GET /orgs/{org}/repos`) a `discover:`
 * rule reads, as a `fetchText` seam. Anything that is not a listing goes to
 * `inner` (a `fakeGithub` for the files), so one seam serves both.
 */
export interface ListedRepo {
  name: string;
  topics?: string[];
  default_branch?: string;
}

export function withOrgListing(
  inner:
    | ((url: string, headers: Record<string, string>) => Promise<string>)
    | undefined,
  org: string,
  repos: ListedRepo[],
  over: { status?: number } = {},
): {
  fetchText: (url: string, headers: Record<string, string>) => Promise<string>;
  listCalls: string[];
} {
  const listCalls: string[] = [];
  return {
    listCalls,
    fetchText: async (url, headers) => {
      const m =
        /^https:\/\/api\.github\.com\/(orgs|users)\/([^/]+)\/repos\?per_page=(\d+)&page=(\d+)&type=all$/.exec(
          url,
        );
      if (!m) {
        if (!inner) throw new Error(`fake listing: unexpected URL ${url}`);
        return inner(url, headers);
      }
      listCalls.push(url);
      if (m[2] !== org || m[1] === "users")
        throw new Error(`GET ${url} → HTTP 404`);
      if (over.status) throw new Error(`GET ${url} → HTTP ${over.status}`);
      const per = Number(m[3]);
      const page = Number(m[4]);
      return JSON.stringify(
        repos.slice((page - 1) * per, page * per).map((r) => ({
          name: r.name,
          full_name: `${org}/${r.name}`,
          topics: r.topics ?? [],
          archived: false,
          default_branch: r.default_branch ?? "main",
        })),
      );
    },
  };
}
