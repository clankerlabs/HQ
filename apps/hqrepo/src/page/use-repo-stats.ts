import { useEffect, useState } from "react";

// Who the page is about is data of the repository that builds it (vite.config.ts reads replica.json).
declare const __REPOSITORY__: string;
declare const __OWNER_NAME__: string;

/** The public repository this page is about: `owner/name`. */
export const REPO = __REPOSITORY__;
export const REPO_URL = `https://github.com/${REPO}`;
/** The display name of the owner of the repository, and where to find them. */
export const OWNER_NAME = __OWNER_NAME__;
export const OWNER_URL = `https://github.com/${REPO.split("/")[0]}`;

/** What the page shows about the repository: read live from GitHub's public API, never from git history. */
interface RepoStats {
  stars: number;
  forks: number;
  openIssues: number;
  license: string | null;
  release: string | null;
}

export type StatsState =
  | { status: "loading" }
  | { status: "ready"; stats: RepoStats }
  | { status: "unavailable" };

const CACHE_KEY = "hqrepo-stats";
const CACHE_MS = 10 * 60 * 1000; // GitHub allows 60 unauthenticated reads an hour per address.

async function getJson<T>(
  path: string,
  signal: AbortSignal,
): Promise<T | null> {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    signal,
    headers: { accept: "application/vnd.github+json" },
  });
  return res.ok ? ((await res.json()) as T) : null;
}

async function readStats(signal: AbortSignal): Promise<RepoStats | null> {
  const [repo, latest] = await Promise.all([
    getJson<{
      stargazers_count: number;
      forks_count: number;
      open_issues_count: number;
      license: { spdx_id: string } | null;
    }>("", signal),
    getJson<{ tag_name: string }>("/releases/latest", signal),
  ]);
  if (!repo) return null;
  // A version without a GitHub release is still a tag: the newest one names it.
  const tag = latest
    ? null
    : await getJson<{ name: string }[]>("/tags?per_page=1", signal);
  return {
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    openIssues: repo.open_issues_count,
    license: repo.license?.spdx_id ?? null,
    release: latest?.tag_name ?? tag?.[0]?.name ?? null,
  };
}

export function useRepoStats(): StatsState {
  const [state, setState] = useState<StatsState>({ status: "loading" });
  useEffect(() => {
    try {
      const cached = JSON.parse(
        sessionStorage.getItem(CACHE_KEY) ?? "null",
      ) as { at: number; stats: RepoStats } | null;
      if (cached && Date.now() - cached.at < CACHE_MS) {
        setState({ status: "ready", stats: cached.stats });
        return;
      }
    } catch {
      // A broken cache entry is read again from the network.
    }
    const abort = new AbortController();
    readStats(abort.signal)
      .then((stats) => {
        if (!stats) return setState({ status: "unavailable" });
        sessionStorage.setItem(
          CACHE_KEY,
          JSON.stringify({ at: Date.now(), stats }),
        );
        setState({ status: "ready", stats });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ status: "unavailable" });
      });
    return () => abort.abort();
  }, []);
  return state;
}

export function formatCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
}
