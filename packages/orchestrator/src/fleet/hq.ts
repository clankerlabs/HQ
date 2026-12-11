import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { memberName, normaliseRepoUrl } from "../schema/fleet.js";
import { FLEET_DIR } from "./fleet-file.js";
import { defaultLayout, resolvedPath, type Layout } from "./layout.js";

/**
 * The HQ and its checkouts.
 *
 * The HQ is a repository of its own, with the `.hq/` folder; the repositories its fleet file
 * lists are directories of the LAYOUT (`layout.ts`). By default they are
 * NEXT to the repository that holds it:
 *
 *   <any parent>/
 *     <repo>/.hq/factory.yml
 *     <name>/        one per fleet entry
 *
 * A pod has this shape already (every repository at `<shared root>/<name>`),
 * a laptop gets it from `fleet clone`, so with no `workspace:` anywhere a
 * checkout is `<repo>/../<name>`. A team or a person may say another place for the
 * checkouts (inside the HQ, two folders up, one repository in a folder of its
 * own name), and then `checkoutDir` is where they say. `<name>` is the entry's
 * member name (`memberName`): the ONE naming rule, the pod's and this file's
 * alike.
 *
 * Nothing in this file names a repository: the HQ is found by looking, and
 * every path it returns is relative to where the fleet file is.
 */

/** Runs `git` with these arguments and answers its trimmed output, or null when it fails. */
export type GitRead = (args: readonly string[]) => string | null;

/** The person's own git, read-only use: no shell, a failure is `null`, never a throw. */
export const gitRead: GitRead = (args) => {
  try {
    return execFileSync("git", [...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};

/** The directory that holds the fleet file: the HQ's root (the `.hq/` folder). */
export function hqRoot(fleetPath: string): string {
  return path.dirname(path.resolve(fleetPath));
}

/**
 * The repository that holds the HQ folder `root`: its parent when `root` is a `.hq/` folder (the
 * checkout the fleet lists as itself), else `root` (a fleet file given by path from elsewhere).
 */
export function hqRepoDir(root: string): string {
  const abs = path.resolve(root);
  return path.basename(abs) === FLEET_DIR ? path.dirname(abs) : abs;
}

/**
 * `owner/name` out of a clone URL, in any of git's spellings: `https://host/
 * owner/name(.git)`, `ssh://git@host/owner/name.git`, `git@host:owner/name.git`
 * (and a proxy's longer path, whose LAST two segments are the repository).
 * `null` for anything without two path segments.
 */
export function remoteSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, "");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*\/(.*)$/.exec(trimmed);
  const scp = scheme ? null : /^[^/@\s]+@[^/:\s]+:(.*)$/.exec(trimmed);
  const rest = scheme?.[1] ?? scp?.[1];
  if (rest === undefined) return null;
  const segments = rest
    .replace(/\.git$/, "")
    .split("/")
    .filter((s) => s !== "");
  if (segments.length < 2) return null;
  const [owner, name] = segments.slice(-2) as [string, string];
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name))
    return null;
  return `${owner}/${name}`;
}

/** The HQ as `owner/name`, from its `origin` remote; `null` when it has none (or is not a git checkout). */
export function hqRepository(
  root: string,
  git: GitRead = gitRead,
): string | null {
  const url = git(["-C", root, "remote", "get-url", "origin"]);
  return url ? remoteSlug(url) : null;
}

/**
 * The repositories the HQ's checkout is of: its `origin`, then its `upstream`. A person who works
 * from a fork has the fork as `origin` and the repository the fleet file names as `upstream`.
 */
export function hqRemotes(root: string, git: GitRead = gitRead): string[] {
  const slugs: string[] = [];
  for (const remote of ["origin", "upstream"]) {
    const url = git(["-C", root, "remote", "get-url", remote]);
    const slug = url ? remoteSlug(url) : null;
    if (slug) slugs.push(slug);
  }
  return slugs;
}

export { isCheckout } from "./fleet-file.js";

/** The commit a checkout is at, or `""` when it has none yet. */
export function headSha(dir: string, git: GitRead = gitRead): string {
  const sha = git(["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"]);
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : "";
}

/**
 * Where a fleet entry's checkout is, by the layout: `<layout root>/<name>`,
 * `<name>` being the directory the pod gives the same entry under its shared
 * root (`memberName`), or the folder `workspace.paths` gives that name. A
 * checkout made by hand keeps the repository's own spelling (`git clone` names
 * the folder after the URL), so when the member name's directory is absent and
 * one spelled exactly like the URL's last segment exists, that one is the
 * checkout. A folder `paths` names is exactly that folder: no second spelling.
 */
export function checkoutDir(
  hq: { layout: Layout },
  entry: { url: string },
): string {
  const root = hq.layout.root;
  const name = memberName(entry.url);
  const named = hq.layout.paths[name];
  if (named !== undefined) return path.resolve(root, named);
  const byName = path.join(root, name);
  if (fs.existsSync(byName)) return byName;
  const exact = normaliseRepoUrl(entry.url)?.name;
  if (exact && exact !== name) {
    const asCloned = path.join(root, exact);
    if (fs.existsSync(asCloned)) return asCloned;
  }
  return byName;
}

/**
 * Which fleet entry IS the HQ, as its `owner/name`; `null` when
 * the HQ is not one of the file's entries. Two ways to be it: the entry's
 * URL is one of the HQ's remotes, `origin` or `upstream` (compared without case), or the entry's checkout
 * directory is the HQ's own directory (a checkout with no remote, or one
 * cloned from a fork, sitting under the entry's name).
 */
export function hqEntry(
  root: string,
  repos: readonly { url: string }[],
  repository: string | readonly string[] | null,
  layout: Layout = defaultLayout(root),
): string | null {
  const want = new Set(
    (repository === null ? [] : [repository].flat()).map((s) =>
      s.toLowerCase(),
    ),
  );
  const here = resolvedPath(hqRepoDir(root));
  let byPlace: string | null = null;
  for (const r of repos) {
    const slug = normaliseRepoUrl(r.url)?.slug;
    if (!slug) continue;
    if (want.has(slug.toLowerCase())) return slug;
    if (byPlace === null && resolvedPath(checkoutDir({ layout }, r)) === here)
      byPlace = slug;
  }
  return byPlace;
}

/** An HQ, looked at once: its root, where its checkouts are, its own `owner/name`, and the fleet entry that is it. */
export interface HQ {
  root: string;
  /** Where the checkouts are on this disk (`layout.ts`). */
  layout: Layout;
  /** `owner/name` from the `origin` remote; `null` without one. */
  repository: string | null;
  /** The slug of the fleet entry that is this repository; `null` when the fleet does not list it. */
  entry: string | null;
}

/**
 * The HQ whose root is `root` (the directory that holds the fleet file), with
 * the layout its checkouts follow. Without one the checkouts are next to it:
 * the pod's shape, and what every caller that never reads `workspace:` wants.
 */
export function hqAt(
  root: string,
  repos: readonly { url: string }[],
  git: GitRead = gitRead,
  layout?: Layout,
): HQ {
  const abs = path.resolve(root);
  const where = layout ?? defaultLayout(abs);
  const repository = hqRepository(abs, git);
  return {
    root: abs,
    layout: where,
    repository,
    entry: hqEntry(abs, repos, hqRemotes(abs, git), where),
  };
}

/** The HQ that holds this fleet file. */
export function resolveHq(
  fleetPath: string,
  repos: readonly { url: string }[],
  git: GitRead = gitRead,
  layout?: Layout,
): HQ {
  return hqAt(hqRoot(fleetPath), repos, git, layout);
}

/** An entry's checkout: the repository that holds the HQ folder for the entry that is the HQ, the layout's directory for every other. */
export function entryDir(hq: HQ, entry: { url: string }): string {
  const slug = normaliseRepoUrl(entry.url)?.slug;
  return slug !== undefined && slug === hq.entry
    ? hqRepoDir(hq.root)
    : checkoutDir(hq, entry);
}

/** A path as the HQ sees it: `.` for itself, `../<name>` beside it, `repos/<name>` inside it; always with `/`. */
export function hqRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel === "" ? "." : rel.split(path.sep).join("/");
}
