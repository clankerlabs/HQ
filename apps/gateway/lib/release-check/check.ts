// One look at what the team's projects are built on. Every request it makes is here.
//
//   GitHub           each project's files, the releases of what it is built on, published security problems
//   npm's registry   which version of a package is the current one, and where the package comes from
//   HQ               one address: {} answers the projects; {found} the ones to look for releases of; each {suggestion}
//                    is judged there; {done} ends the check. src/release-checks.js is the other side.

import { type Release, type Use, affected, compare, filesToRead, fixedIn, highlights, newest, oldest, projectOf, releasedBy, repositoryOf, usesOf, versionOf, worthTaking } from "./rules.ts";

type Get = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;
type Found = { key: string; version: string; projects: string[]; runs: boolean; count: number };
type Problem = { name: string; severity: string; summary: string; fixed: string };

const GITHUB = "https://api.github.com";
const FOUND_MAX = 60;
/** HQ takes 16 KB in one call; a large team's list, with every project's name, could be more. */
const TOLD_MAX = 14_000;
const AT_ONCE = 6;
const FILE_MAX = 12_000_000;
const SERIOUS = ["critical", "high"];
const clip = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A few at a time, in order: neither GitHub nor this program is asked for everything at once. */
async function each<T, R>(list: T[], work: (item: T) => Promise<R>): Promise<R[]> {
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

type Suggestion = { key: string; also: string[]; from: string; to: string; projects: string[]; url: string; adds: string[]; security: { id: string; severity: string; summary: string }[] };

/** Packages one release moves together (`react` and `react-dom`) are one suggestion. */
function together(all: Suggestion[]): Suggestion[] {
  const out = new Map<string, Suggestion>();
  for (const s of all) {
    const id = s.url ? `${s.url} ${s.from} ${s.to}` : s.key;
    const had = out.get(id);
    if (!had) out.set(id, s);
    else out.set(id, { ...had, also: [...had.also, s.key], projects: [...new Set([...had.projects, ...s.projects])], security: [...had.security, ...s.security.filter((p) => !had.security.some((h) => h.id === p.id))] });
  }
  return [...out.values()];
}

export async function check({ fetch, token, hq, now = Date.now() }: { fetch: Get; token: string; hq: string; now?: number }) {
  const problems: string[] = [];

  const github = (path: string, accept = "application/vnd.github+json") => fetch(`${GITHUB}${path}`, { headers: { accept, authorization: `Bearer ${token}`, "user-agent": "hq-release-checks", "x-github-api-version": "2022-11-28" } });
  /** What GitHub answers, or null when there is no such thing for this account. Anything else ends the check: it would say "nothing new" of what it never read. */
  const read = async (path: string) => {
    const res = await github(path);
    if (res.ok) return res.json() as Promise<any>;
    if ([404, 409, 451].includes(res.status)) return null;
    throw new Error(res.status === 401 ? "GitHub no longer accepts the account" : `GitHub answered ${res.status}`);
  };
  const tell = async (body: unknown) => {
    const res = await fetch(hq, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`HQ answered ${res.status}`);
    return res.json() as Promise<any>;
  };

  const { projects } = (await tell({})) as { projects: string[] };

  try {
    const read_ = await each(projects, async (project) => ({ project, uses: await usesIn(project) }));
    const found = new Map<string, Found>();
    for (const { project, uses } of read_)
      for (const use of uses) {
        const had = found.get(use.key);
        const name = project.slice(project.indexOf("/") + 1);
        // Several versions of one thing: the oldest is the one to move.
        found.set(use.key, had ? { key: use.key, version: oldest([had.version, use.version]), projects: [...new Set([...had.projects, name])], runs: had.runs || use.runs, count: had.count + 1 } : { key: use.key, version: use.version, projects: [name], runs: use.runs, count: 1 });
      }
    // Images first, then what most projects need: HQ follows the first ones until somebody chooses.
    const all = [...found.values()].sort((a, b) => Number(b.key.startsWith("image:")) - Number(a.key.startsWith("image:")) || b.projects.length - a.projects.length || b.count - a.count || a.key.localeCompare(b.key));
    const listed = all.slice(0, FOUND_MAX).map(({ key, version, projects: on }) => ({ key, version, projects: on.slice(0, 10) }));
    while (new TextEncoder().encode(JSON.stringify(listed)).length > TOLD_MAX) listed.pop();
    const { follow } = (await tell({ found: listed })) as { follow: string[] };

    const security = await securityOf(all);
    const followed = all.filter((f) => follow.includes(f.key));
    const looked = await each([...new Set([...followed, ...all.filter((f) => security.has(f.key))])], async (f) => suggestionFor(f, security.get(f.key) ?? [], followed.includes(f)));
    const worth = together(looked.flatMap((s) => (s ? [s] : []))).sort((a, b) => b.security.length - a.security.length);
    for (const suggestion of worth) await tell({ suggestion });
    await tell({ done: true, problems: problems.slice(0, 5) });
    return { found: all.length, suggested: worth.length };
  } catch (e) {
    await tell({ done: true, problems: [clip(e instanceof Error ? e.message : "", 200) || "The check did not finish"] }).catch(() => null);
    throw e;
  }

  async function usesIn(project: string): Promise<Use[]> {
    const tree = await read(`/repos/${project}/git/trees/HEAD?recursive=1`);
    if (!tree) {
      problems.push(`${project} could not be read with this GitHub account`);
      return [];
    }
    const paths = (tree.tree as { path: string; type: string; size?: number }[]).filter((t) => t.type === "blob" && (t.size ?? 0) <= FILE_MAX).map((t) => t.path);
    const files = new Map<string, string>();
    for (const path of filesToRead(paths)) {
      const res = await github(`/repos/${project}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, "application/vnd.github.raw+json");
      if (res.ok) files.set(path, await res.text());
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
      const q = new URLSearchParams({ ecosystem: "npm", per_page: "100", affects: some.map((f) => `${f.key.slice(4)}@${f.version}`).join(",") });
      for (const a of (await read(`/advisories?${q}`)) ?? [])
        for (const v of a.vulnerabilities ?? []) {
          const f = some.find((x) => x.key === `npm:${v.package?.name}`);
          if (!f || !SERIOUS.includes(a.severity) || !affected(v.vulnerable_version_range ?? "", f.version)) continue;
          const fixed = fixedIn([v.first_patched_version ?? ""], f.version);
          if (fixed) add(f.key, { name: a.ghsa_id, severity: a.severity, summary: clip(a.summary, 160), fixed });
        }
    }
    await each(all.filter((f) => f.key.startsWith("image:")), async (f) => {
      const project = projectOf(f.key.slice(6));
      for (const a of (project && (await read(`/repos/${project}/security-advisories?state=published&per_page=100`))) || [])
        for (const v of a.vulnerabilities ?? []) {
          if (!SERIOUS.includes(a.severity) || !affected(v.vulnerable_version_range ?? "", f.version)) continue;
          const fixed = fixedIn(String(v.patched_versions ?? "").split(","), f.version);
          if (fixed) add(f.key, { name: a.ghsa_id, severity: a.severity, summary: clip(a.summary, 160), fixed });
        }
    });
    return out;
  }

  async function suggestionFor(f: Found, bad: Problem[], followed: boolean): Promise<Suggestion | null> {
    const kind = f.key.slice(0, f.key.indexOf(":"));
    const name = f.key.slice(kind.length + 1);
    let project: string | null = null;
    let current: string | null = null;
    if (kind === "npm") {
      const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`, { headers: { accept: "application/json" } });
      const latest = res.ok ? ((await res.json()) as { version?: string; repository?: unknown }) : {};
      project = repositoryOf(latest.repository);
      current = latest.version ?? null;
    } else project = projectOf(name);

    const releases: Release[] = ((project && (await read(`/repos/${project}/releases?per_page=100`))) || [])
      .filter((r: any) => !r.draft && !r.prerelease && Number.isFinite(Date.parse(r.published_at)))
      .map((r: any) => ({ tag: String(r.tag_name), name: String(r.name ?? ""), body: String(r.body ?? ""), url: String(r.html_url), at: Date.parse(r.published_at) }));
    // A package's current version is npm's word: a release past it is a preview or another line.
    const top = current && versionOf(current);
    const ours = releases.filter((r) => {
      const v = releasedBy(r.tag, name);
      return v && (!top || compare(v, top) <= 0);
    });
    // A guess at an image's project counts only when it released the version in use.
    const known = kind === "npm" || ours.some((r) => compare(releasedBy(r.tag, name)!, versionOf(f.version)!) === 0);
    const newer = followed && known ? worthTaking(ours, name, f.version, now) : null;
    // Without a lockfile a range may already have let it in: only what no range lets in is news.
    const better = newer && (f.runs || versionOf(newer.version)![0] !== versionOf(f.version)![0]) ? newer : null;
    if (!better && !bad.length) return null;

    const to = newest([...bad.map((b) => b.fixed), ...(better ? [better.version] : [])]);
    const release = ours.find((r) => compare(releasedBy(r.tag, name)!, versionOf(to)!) === 0);
    return {
      key: f.key,
      also: [] as string[],
      from: f.version,
      to,
      projects: f.projects.slice(0, 10),
      url: release?.url ?? better?.url ?? (project ? `https://github.com/${project}/releases` : ""),
      adds: better ? highlights(better.on.map((r) => r.body)) : [],
      security: bad.sort((a, b) => SERIOUS.indexOf(a.severity) - SERIOUS.indexOf(b.severity)).slice(0, 5).map(({ name: id, severity, summary }) => ({ id, severity, summary })),
    };
  }
}
