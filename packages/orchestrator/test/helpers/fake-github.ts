/**
 * A fake of the GitHub endpoints the fleet reader calls, shaped as the
 * `fetchText(url, headers)` seam `host-ref.ts` exposes:
 *
 *   GET /repos/{o}/{r}/commits/{ref}            Accept: application/vnd.github.sha  → the sha, as text
 *   GET /repos/{o}/{r}/contents/{path}?ref={sha} Accept: application/vnd.github.raw+json → the file
 *   GET /repos/{o}/{r}/git/trees/{sha}?recursive=1 Accept: application/vnd.github+json → every path of `files`
 *
 * Anything else — an unknown repo, a branch that does not exist, a path
 * missing at that sha, a contents call at a BRANCH instead of a sha — throws
 * the same `HTTP 404` shape the real default fetcher does, so a test asserts
 * the reader's wrapped message and not the fake's.
 */
export interface FakeRepo {
  /** branch/tag → sha. */
  branches?: Record<string, string>;
  /** path → text, at EVERY sha the repo knows (branch shas and any extra listed in `shas`). */
  files?: Record<string, string>;
  /** Extra shas the contents endpoint answers for (a pinned `ref:`). */
  shas?: string[];
  /** The trees endpoint says its listing was cut short. */
  truncatedTree?: boolean;
}

export interface FakeGithub {
  fetchText: (url: string, headers: Record<string, string>) => Promise<string>;
  /** Every URL fetched, in order — for cache and media-type assertions. */
  calls: { url: string; headers: Record<string, string> }[];
}

const COMMITS =
  /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/commits\/([^?]+)$/;
const TREES =
  /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^?]+)\?recursive=1$/;
const CONTENTS =
  /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/contents\/([^?]+)\?ref=([^&]+)$/;

export function fakeGithub(repos: Record<string, FakeRepo>): FakeGithub {
  const calls: FakeGithub["calls"] = [];
  const notFound = (url: string) =>
    new Error(
      `GET ${url} → HTTP 404 (private repo? set FACTORY_GITHUB_TOKEN, or github_app_from in the workflow)`,
    );
  return {
    calls,
    fetchText: async (url, headers) => {
      calls.push({ url, headers });
      const c = COMMITS.exec(url);
      if (c) {
        const repo =
          repos[`${decodeURIComponent(c[1]!)}/${decodeURIComponent(c[2]!)}`];
        const sha = repo?.branches?.[decodeURIComponent(c[3]!)];
        if (!sha || headers.Accept !== "application/vnd.github.sha")
          throw notFound(url);
        return sha;
      }
      const t = TREES.exec(url);
      if (t) {
        const repo =
          repos[`${decodeURIComponent(t[1]!)}/${decodeURIComponent(t[2]!)}`];
        const known = new Set([
          ...Object.values(repo?.branches ?? {}),
          ...(repo?.shas ?? []),
        ]);
        if (
          !repo ||
          !known.has(decodeURIComponent(t[3]!)) ||
          headers.Accept !== "application/vnd.github+json"
        )
          throw notFound(url);
        return JSON.stringify({
          tree: Object.keys(repo.files ?? {}).map((path) => ({
            path,
            type: "blob",
          })),
          truncated: repo.truncatedTree === true,
        });
      }
      const f = CONTENTS.exec(url);
      if (f) {
        const repo =
          repos[`${decodeURIComponent(f[1]!)}/${decodeURIComponent(f[2]!)}`];
        const ref = decodeURIComponent(f[4]!);
        const known = new Set([
          ...Object.values(repo?.branches ?? {}),
          ...(repo?.shas ?? []),
        ]);
        const text = repo?.files?.[decodeURIComponent(f[3]!)];
        if (
          !repo ||
          !known.has(ref) ||
          text === undefined ||
          headers.Accept !== "application/vnd.github.raw+json"
        )
          throw notFound(url);
        return text;
      }
      throw new Error(`fake GitHub: unexpected URL ${url}`);
    },
  };
}
