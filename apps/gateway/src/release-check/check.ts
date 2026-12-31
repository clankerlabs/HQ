// One look at what the team's projects are built on. Every request it makes is here.
//
//   GitHub           each project's files, the releases of what it is built on, published security problems
//   npm's registry   which version of a package is the current one, and where the package comes from
//   HQ               one address: {} answers the projects, and each {suggestion} is judged there. src/integrations/release-checks.ts
//                    is the other side.

import {
  type Release,
  type Use,
  affected,
  compare,
  filesToRead,
  fixedIn,
  highlights,
  newest,
  oldest,
  projectOf,
  releasedBy,
  repositoryOf,
  usesOf,
  versionOf,
  worthTaking,
} from "./rules.ts";

type Get = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<Response>;
type Found = {
  key: string;
  version: string;
  projects: string[];
  runs: boolean;
  count: number;
};
type Problem = {
  name: string;
  severity: string;
  summary: string;
  fixed: string;
};

const GITHUB = "https://api.github.com";
const AT_ONCE = 6;
const FILE_MAX = 12_000_000;
const SERIOUS = ["critical", "high"];
const clip = (s: unknown, max: number) =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** A few at a time, in order: neither GitHub nor this program is asked for everything at once. */
async function each<T, R>(
  list: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await work(list[i]!);
      }
    }),
  );
  return out;
}

type Suggestion = {
  key: string;
  also: string[];
  from: string;
  to: string;
  projects: string[];
  url: string;
  adds: string[];
  security: { id: string; severity: string; summary: string }[];
};

/** Packages one release moves together (`react` and `react-dom`) are one suggestion. */
function together(all: Suggestion[]): Suggestion[] {
  const out = new Map<string, Suggestion>();
  for (const suggestion of all) {
    const id = suggestion.url
      ? `${suggestion.url} ${suggestion.from} ${suggestion.to}`
      : suggestion.key;
    const had = out.get(id);
    if (!had) out.set(id, suggestion);
    else
      out.set(id, {
        ...had,
        also: [...had.also, suggestion.key],
        projects: [...new Set([...had.projects, ...suggestion.projects])],
        security: [
          ...had.security,
          ...suggestion.security.filter(
            (p) => !had.security.some((h) => h.id === p.id),
          ),
        ],
      });
  }
  return [...out.values()];
}

/** What this reads of a release in GitHub's answer. */
interface GithubRelease {
  readonly tag_name: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly html_url: string;
  readonly published_at: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
}

/** What this reads of a published security advisory, GitHub's own or a repository's. */
interface GithubAdvisory {
  readonly ghsa_id: string;
  readonly severity: string;
  readonly summary: string;
  readonly vulnerabilities?: readonly {
    readonly package?: { readonly name?: string };
    readonly vulnerable_version_range?: string;
    readonly first_patched_version?: string;
    readonly patched_versions?: string;
  }[];
}

export async function check({
  fetch,
  token,
  hq,
  lookAt,
  leaveOut,
  now = Date.now(),
}: {
  fetch: Get;
  token: string;
  hq: string;
  lookAt: number;
  leaveOut: string[];
  now?: number;
}) {
  const problems: string[] = [];

  const github = (path: string, accept = "application/vnd.github+json") =>
    fetch(`${GITHUB}${path}`, {
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "user-agent": "hq-release-checks",
        "x-github-api-version": "2022-11-28",
      },
    });
  /** What GitHub answers, or null when there is no such thing for this account. Anything else ends the check: it would say "nothing new" of what it never read. */
  const read = async <T>(path: string): Promise<T | null> => {
    const response = await github(path);
    if (response.ok) return (await response.json()) as T;
    if ([404, 409, 451].includes(response.status)) return null;
    throw new Error(
      response.status === 401
        ? "GitHub no longer accepts the account"
        : `GitHub answered ${response.status}`,
    );
  };
  const tell = async (body: unknown): Promise<unknown> => {
    const response = await fetch(hq, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 404)
      throw new Error(
        "HQ takes no suggestions from here any more. Remove Release checks and add it again",
      );
    if (!response.ok) throw new Error(`HQ answered ${response.status}`);
    return response.json();
  };

  const { projects } = (await tell({})) as { projects: string[] };

  const found = new Map<string, Found>();
  for (const { project, uses } of await each(projects, async (project) => ({
    project,
    uses: await usesIn(project),
  })))
    for (const use of uses) {
      const had = found.get(use.key);
      const name = project.slice(project.indexOf("/") + 1);
      // Several versions of one thing: the oldest is the one to move.
      found.set(
        use.key,
        had
          ? {
              key: use.key,
              version: oldest([had.version, use.version]),
              projects: [...new Set([...had.projects, name])],
              runs: had.runs || use.runs,
              count: had.count + 1,
            }
          : {
              key: use.key,
              version: use.version,
              projects: [name],
              runs: use.runs,
              count: 1,
            },
      );
    }
  // Images first, then what most projects need.
  const all = [...found.values()].sort(
    (a, b) =>
      Number(b.key.startsWith("image:")) - Number(a.key.startsWith("image:")) ||
      b.projects.length - a.projects.length ||
      b.count - a.count ||
      a.key.localeCompare(b.key),
  );
  const followed = all
    .filter((f) => !leaveOut.includes(f.key.slice(f.key.indexOf(":") + 1)))
    .slice(0, lookAt);

  const security = await securityOf(all);
  const looked = await each(
    [...new Set([...followed, ...all.filter((f) => security.has(f.key))])],
    async (f) =>
      suggestionFor(f, security.get(f.key) ?? [], followed.includes(f)),
  );
  const worth = together(looked.flatMap((s) => (s ? [s] : []))).sort(
    (a, b) => b.security.length - a.security.length,
  );
  let tasks = 0;
  for (const suggestion of worth)
    if (((await tell({ suggestion })) as { task: unknown }).task) tasks += 1;
  return {
    found: all.length,
    suggested: worth.length,
    tasks,
    problems: problems.slice(0, 5),
  };

  async function usesIn(project: string): Promise<Use[]> {
    const tree = await read<{
      tree: { path: string; type: string; size?: number }[];
    }>(`/repos/${project}/git/trees/HEAD?recursive=1`);
    if (!tree) {
      problems.push(`${project} could not be read with this GitHub account`);
      return [];
    }
    const paths = tree.tree
      .filter((t) => t.type === "blob" && (t.size ?? 0) <= FILE_MAX)
      .map((t) => t.path);
    const files = new Map<string, string>();
    for (const path of filesToRead(paths)) {
      const response = await github(
        `/repos/${project}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
        "application/vnd.github.raw+json",
      );
      if (response.ok) files.set(path, await response.text());
    }
    return usesOf(files);
  }

  /** Published high and critical problems of the versions in use, by what they are in. */
  async function securityOf(all: Found[]): Promise<Map<string, Problem[]>> {
    const out = new Map<string, Problem[]>();
    const add = (key: string, p: Problem) => {
      const had = out.get(key) ?? [];
      if (!had.some((h) => h.name === p.name)) out.set(key, [...had, p]);
    };
    // Only what is known to be the version that runs: a range alone would accuse a project that already took the fix.
    const packages = all.filter((f) => f.runs && f.key.startsWith("npm:"));
    for (let i = 0; i < packages.length; i += 50) {
      const some = packages.slice(i, i + 50);
      const query = new URLSearchParams({
        ecosystem: "npm",
        per_page: "100",
        affects: some.map((f) => `${f.key.slice(4)}@${f.version}`).join(","),
      });
      for (const advisory of (await read<GithubAdvisory[]>(
        `/advisories?${query}`,
      )) ?? [])
        for (const vulnerability of advisory.vulnerabilities ?? []) {
          const f = some.find(
            (x) => x.key === `npm:${vulnerability.package?.name}`,
          );
          if (
            !f ||
            !SERIOUS.includes(advisory.severity) ||
            !affected(vulnerability.vulnerable_version_range ?? "", f.version)
          )
            continue;
          const fixed = fixedIn(
            [vulnerability.first_patched_version ?? ""],
            f.version,
          );
          if (fixed)
            add(f.key, {
              name: advisory.ghsa_id,
              severity: advisory.severity,
              summary: clip(advisory.summary, 160),
              fixed,
            });
        }
    }
    await each(
      all.filter((f) => f.key.startsWith("image:")),
      async (f) => {
        const project = projectOf(f.key.slice(6));
        for (const advisory of (project &&
          (await read<GithubAdvisory[]>(
            `/repos/${project}/security-advisories?state=published&per_page=100`,
          ))) ||
          [])
          for (const vulnerability of advisory.vulnerabilities ?? []) {
            if (
              !SERIOUS.includes(advisory.severity) ||
              !affected(vulnerability.vulnerable_version_range ?? "", f.version)
            )
              continue;
            const fixed = fixedIn(
              String(vulnerability.patched_versions ?? "").split(","),
              f.version,
            );
            if (fixed)
              add(f.key, {
                name: advisory.ghsa_id,
                severity: advisory.severity,
                summary: clip(advisory.summary, 160),
                fixed,
              });
          }
      },
    );
    return out;
  }

  async function suggestionFor(
    f: Found,
    bad: Problem[],
    followed: boolean,
  ): Promise<Suggestion | null> {
    const kind = f.key.slice(0, f.key.indexOf(":"));
    const name = f.key.slice(kind.length + 1);
    let project: string | null = null;
    let current: string | null = null;
    if (kind === "npm") {
      const response = await fetch(
        `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`,
        { headers: { accept: "application/json" } },
      );
      const latest = response.ok
        ? ((await response.json()) as {
            version?: string;
            repository?: unknown;
          })
        : {};
      project = repositoryOf(latest.repository);
      current = latest.version ?? null;
    } else project = projectOf(name);

    const releases: Release[] = (
      (project &&
        (await read<GithubRelease[]>(
          `/repos/${project}/releases?per_page=100`,
        ))) ||
      []
    )
      .filter(
        (r) =>
          !r.draft &&
          !r.prerelease &&
          Number.isFinite(Date.parse(r.published_at)),
      )
      .map((r) => ({
        tag: String(r.tag_name),
        name: String(r.name ?? ""),
        body: String(r.body ?? ""),
        url: String(r.html_url),
        at: Date.parse(r.published_at),
      }));
    // A package's current version is npm's word: a release past it is a preview or another line.
    const top = current && versionOf(current);
    const ours = releases.filter((r) => {
      const v = releasedBy(r.tag, name);
      return v && (!top || compare(v, top) <= 0);
    });
    // A guess at an image's project counts only when it released the version in use.
    const known =
      kind === "npm" ||
      ours.some(
        (r) => compare(releasedBy(r.tag, name)!, versionOf(f.version)!) === 0,
      );
    const newer =
      followed && known ? worthTaking(ours, name, f.version, now) : null;
    // Without a lockfile a range may already have let it in: only what no range lets in is news.
    const better =
      newer &&
      (f.runs || versionOf(newer.version)![0] !== versionOf(f.version)![0])
        ? newer
        : null;
    if (!better && !bad.length) return null;

    const to = newest([
      ...bad.map((b) => b.fixed),
      ...(better ? [better.version] : []),
    ]);
    const release = ours.find(
      (r) => compare(releasedBy(r.tag, name)!, versionOf(to)!) === 0,
    );
    return {
      key: f.key,
      also: [] as string[],
      from: f.version,
      to,
      projects: f.projects.slice(0, 10),
      url:
        release?.url ??
        better?.url ??
        (project ? `https://github.com/${project}/releases` : ""),
      adds: better ? highlights(better.on.map((r) => r.body)) : [],
      security: bad
        .sort(
          (a, b) => SERIOUS.indexOf(a.severity) - SERIOUS.indexOf(b.severity),
        )
        .slice(0, 5)
        .map(({ name: id, severity, summary }) => ({ id, severity, summary })),
    };
  }
}
