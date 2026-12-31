import { loadComposeFiles, localFile } from "../devcontainer/compose.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  defaultFetchText,
  repoFetchRequest,
  resolveHostRef,
  type HostRefResolvers,
  type ResolvedHost,
} from "./host-ref.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import { formatIssues } from "../validate/issues.ts";
import { hqAt } from "./hq.ts";
import { entryWithTeamTools } from "./team-tools.ts";
import { fleetOneHost, fleetView, isMultiHost } from "./placement.ts";
import { applyAllow, type FleetAllow } from "../schema/allow.ts";
import {
  assignSshPorts,
  coordinationRepo,
  FleetSchema,
  isSha,
  isIsolatedEntry,
  isOnDemandEntry,
  isWorkspaceEntry,
  normaliseRepoUrl,
  type Fleet,
  type FleetPod,
  type FleetRepo,
} from "../schema/fleet.ts";
import {
  expandFleet,
  type DiscoveryRuleReport,
  type EntrySource,
  type RetainedMember,
} from "./discover.ts";
import {
  parseDevcontainer as defaultParseDevcontainer,
  type DevcontainerParseResult,
  type ParseDevcontainer,
} from "./parse-devcontainer.ts";

/**
 * Reads a fleet file end to end: load + validate (`schema/fleet.ts`),
 * resolve the host (a ref (a path or a repository reference), relative to the fleet
 * file, or the inline spec), then for every ENABLED repo fetch its
 * dev-container file at `ref` through the GitHub contents API.
 *
 * Two GitHub calls per repo at most, both through `host-ref.ts`'s fetch seam
 * and the same `FACTORY_GITHUB_TOKEN` the `repo:` host form uses (the value
 * `orchestrator-deploy.yml`'s `github_app_from` resolves):
 *
 *   1. a branch/tag `ref` → `GET /repos/{o}/{r}/commits/{ref}` with
 *      `Accept: application/vnd.github.sha`, which answers the bare sha —
 *      recorded beside the ref so a run summary says WHICH develop it read.
 *      A 40-hex `ref` is already a sha: no call.
 *   2. `GET /repos/{o}/{r}/contents/{devcontainer}?ref={sha}` as raw text —
 *      at the SHA, not the branch, so the two answers cannot straddle a push.
 *
 * A WORKSPACE entry (`devcontainer: false`) makes call 1 only:
 * the pod clones it at the sha, there is no file to read.
 *
 * Responses are cached per run by URL (`cache`), so a fleet that lists one
 * repo twice at one ref — refused by the schema, but a sync over N
 * containers of one repo is the real case — costs one fetch.
 *
 * The dev-container file is parsed through `parse-devcontainer.ts` (the
 * devcontainer.json reader behind one seam, injectable for tests): the fleet entry's `access`,
 * its url and the fleet's host ref travel with the text, because those are
 * the three things the file itself cannot carry.
 */

/**
 * A workspace entry's "read": nothing to parse, nothing that can fail. The
 * two empty lists keep every consumer that treats `status !== "resolved"`
 * as "carry its errors" compiling; the pod-aware verbs route on `kind`.
 */
interface WorkspaceEntryRead {
  status: "workspace";
  errors: [];
  warnings: [];
}

export interface FleetRepoResolved {
  /** A container member (a dev-container file at `ref`) or a workspace clone (`devcontainer: false`). */
  kind: "container" | "workspace";
  /** `https://github.com/owner/name`. */
  url: string;
  /** `owner/name`. */
  slug: string;
  /** As written in the fleet file. */
  ref: string;
  /** The commit `ref` resolved to (equal to `ref` when it was already a sha). */
  sha: string;
  /** The path the file was read from; `""` for a workspace (it has none). */
  devcontainerPath: string;
  devcontainerText: string;
  /** The parsed file (the devcontainer.json reader): the resolved manifest, or its errors; `workspace` for a clone-only entry. */
  devcontainer: DevcontainerParseResult | WorkspaceEntryRead;
  /** The member's sshd port inside the developer's pod — container entries of a POD fleet only. */
  sshPort?: number | undefined;
  /** `repos[].pod.sibling` (default true): this checkout is a sibling in every member when `pod.siblings` is on. Container entries of a POD fleet only. */
  sibling?: boolean | undefined;
  /** `repos[].pod.isolated`: this member runs in its own network namespace (only present when `true`). Container entries of a POD fleet only. */
  isolated?: true | undefined;
  /** The entry's `owner` (a team slug), when the fleet file names one. */
  owner?: string | undefined;
  /** What the fleet file grants the entry (`allow`), and what the host adds to it (team-tools.ts); absent = nothing. A container entry's read was judged against it. */
  allow?: FleetAllow | undefined;
  /** `on-demand` when the entry says `pod.start: on-demand` (absent = always on): the pod runs its container only once a developer selects it. */
  start?: "on-demand" | undefined;
  /** `discovered` when the entry was expanded from a `discover` rule; absent for an entry written in the fleet file. */
  source?: EntrySource | undefined;
  /** A discovered entry carried forward from the previous record because its rule's listing was unreachable. */
  retained?: true | undefined;
}

/**
 * An entry's checkout ON DISK, for a read that takes the repositories from the
 * directories next to the fleet file instead of from GitHub (`validate
 * --siblings`, fleet/hq.ts): where it is, what to call it in a message, and
 * the commit it is at. `dir: null` = that entry is not checked out.
 */
interface LocalCheckout {
  /** The checkout's directory; `null` when it is not there. */
  dir: string | null;
  /** The place as the person sees it (`.`, `../api`). */
  label: string;
  /** The checkout's commit (`""` for a checkout with none yet). */
  sha: string;
}
export type FindLocalCheckout = (repo: { url: string }) => LocalCheckout;

export interface FleetRead {
  fleet: Fleet;
  host: ResolvedHost;
  repos: FleetRepoResolved[];
  /** Slugs of `enabled: false` entries — listed, not read. */
  skipped: string[];
  /** The fleet's `pod:` block with every default filled; absent for a single-container fleet. */
  pod?: FleetPod | undefined;
  /** One report per `discover` rule (what it found, joined, left pending, excluded, or why it was unreachable); absent without rules. */
  discovery?: DiscoveryRuleReport[] | undefined;
  /**
   * The entry (`owner/name`) that IS the HQ: the repository whose own checkout holds this
   * fleet file, matched by its `origin` remote (`fleet/hq.ts`). Absent when the HQ is not a fleet
   * entry, when the fleet was not read from a checkout, or when that checkout has no remote.
   */
  hq?: string | undefined;
}

export interface FleetReadOptions {
  /** The fleet file's directory: a `./hosts/x.yml` host ref is relative to it. */
  baseDir: string;
  /** For messages: the fleet file's path. */
  label: string;
  /** The same seams `host-ref.ts` takes; `fetchText` also serves the two GitHub calls above. */
  resolvers?: HostRefResolvers;
  /** Per-run response cache, keyed by URL. Pass one in to share it across reads. */
  cache?: Map<string, Promise<string>>;
  /** An ALREADY-LOADED host (`--host <id>`): used as-is, the fleet's own `host:` is not resolved. */
  host?: ResolvedHost;
  parseDevcontainer?: ParseDevcontainer;
  /** Read ONLY these entries (slugs or URLs) — a single-repo verb need not fetch the whole fleet. */
  only?: string[] | undefined;
  /** Members a previous record holds: a `discover` rule whose listing is unreachable keeps them (never a removal on a failed listing). */
  retain?: readonly RetainedMember[] | undefined;
  /** Read every entry from its checkout on disk; no GitHub call is made for a repository. */
  local?: FindLocalCheckout | undefined;
}

/**
 * The ONE place a pod member's `coordination.space` stops being its own
 * repository's name: the pod's space is the name of the fleet's
 * coordination repository (`coordinationRepo`: `pod.default`, else the first). A member's file cannot spell a space (the
 * block is strict, no `space` key), so there is nothing to contradict; a
 * member without `coordination:` stays without it.
 */
function withCoordinationSpace(
  r: FleetRepoResolved,
  space: string,
): FleetRepoResolved {
  const d = r.devcontainer;
  if (d.status !== "resolved" || !d.manifest.coordination) return r;
  return {
    ...r,
    devcontainer: {
      ...d,
      manifest: {
        ...d.manifest,
        coordination: { ...d.manifest.coordination, space },
      },
    },
  };
}

export function parseFleetText(
  text: string,
  label: string,
): { fleet?: Fleet; errors: string[] } {
  let raw: unknown;
  try {
    raw = yaml.parse(text);
  } catch (e) {
    return { errors: [`${label} is not valid YAML: ${(e as Error).message}`] };
  }
  const result = FleetSchema.safeParse(raw);
  if (!result.success)
    return {
      errors: [`${label} is invalid:\n${formatIssues(result.error.issues)}`],
    };
  return { fleet: result.data, errors: [] };
}

/** What every verb that needs a server says of a fleet that has none. */
export const noHostYet = (label: string): string =>
  `${label} names no server yet: \`hq setup host --profile <name>\` makes one (\`hq profiles\` lists them)`;

/** The host behind a fleet's `host:` — a ref resolved relative to the fleet file, or the inline spec (already validated by the schema). */
export async function resolveFleetHost(
  fleet: Fleet,
  opts: { baseDir: string; label: string; resolvers?: HostRefResolvers },
): Promise<ResolvedHost> {
  if (fleet.host === undefined && fleet.hosts === undefined)
    throw new ActionNeededError(noHostYet(opts.label));
  if (fleet.host === undefined)
    throw new Error(
      `${opts.label} names several hosts (\`hosts\`): this verb is for one of them — pass --host <id> (docs/fleet.md, "Several hosts")`,
    );
  if (typeof fleet.host === "string")
    return resolveHostRef(fleet.host, {
      baseDir: opts.baseDir,
      ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
    });
  // The union's object arm IS `HostSpecSchema`, so the output is the typed,
  // defaulted host spec already — nothing to resolve.
  return { spec: fleet.host, source: `${opts.label} (inline host)` };
}

/** The commits-API request that turns a branch/tag into a sha. Exported so a test can pin the media type. */
export function commitShaRequest(
  id: { owner: string; name: string },
  ref: string,
  env: NodeJS.ProcessEnv,
): { url: string; headers: Record<string, string> } {
  const url = `https://api.github.com/repos/${encodeURIComponent(id.owner)}/${encodeURIComponent(id.name)}/commits/${encodeURIComponent(ref)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.sha",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = env.FACTORY_GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return { url, headers };
}

/** Reads ONE fleet entry: ref → sha, then (a container entry) the dev-container file at that sha. */
async function readFleetRepo(
  repo: FleetRepo,
  opts: {
    fetchText: (
      url: string,
      headers: Record<string, string>,
    ) => Promise<string>;
    env: NodeJS.ProcessEnv;
    parseDevcontainer: ParseDevcontainer;
    /** The host's `image.namespace`. */
    imageNamespace?: string | undefined;
    /** The fleet's `host:` when it is a ref string (an inline spec has none). */
    hostRef?: string | undefined;
    /** The entry's pod ssh port (a container entry of a POD fleet). */
    sshPort?: number | undefined;
    /** The entry's `pod.sibling` (a container entry of a POD fleet). */
    sibling?: boolean | undefined;
    /** The entry's `pod.isolated`, when `true` (a container entry of a POD fleet). */
    isolated?: true | undefined;
    /** The entry's `pod.start`, when `on-demand` (a container entry of a POD fleet). */
    start?: "on-demand" | undefined;
    /** Where the entry's checkout is on disk: the file is read there, and nothing is fetched. */
    local?: LocalCheckout | undefined;
  },
): Promise<FleetRepoResolved> {
  const id = normaliseRepoUrl(repo.url)!;
  const local = opts.local;
  let sha: string;
  if (local) {
    // The checkout's own commit, whatever the fleet pins: the point of a
    // local read is to check what is on disk before it is pushed.
    if (local.dir === null && !isWorkspaceEntry(repo))
      throw new Error(
        `fleet repo \`${id.slug}\`: not checked out at ${local.label}: a local read takes each repository's files from the directory next to the fleet file (\`hq fleet clone\` fetches the missing ones)`,
      );
    sha = local.sha;
  } else if (isSha(repo.ref)) {
    sha = repo.ref;
  } else {
    const req = commitShaRequest(id, repo.ref, opts.env);
    let answer: string;
    try {
      answer = await opts.fetchText(req.url, req.headers);
    } catch (e) {
      throw new Error(
        `fleet repo \`${id.slug}\`: cannot resolve ref \`${repo.ref}\` to a commit (${(e as Error).message})`,
      );
    }
    sha = answer.trim();
    if (!isSha(sha))
      throw new Error(
        `fleet repo \`${id.slug}\`: resolving ref \`${repo.ref}\` returned \`${sha.slice(0, 60)}\`, not a commit sha`,
      );
  }

  if (isWorkspaceEntry(repo))
    return {
      kind: "workspace",
      url: id.url,
      slug: id.slug,
      ref: repo.ref,
      sha,
      devcontainerPath: "",
      devcontainerText: "",
      devcontainer: { status: "workspace", errors: [], warnings: [] },
    };

  const devcontainerPath = repo.devcontainer as string; // a path: `false` and `start: clone` returned above
  let text: string;
  if (local) {
    try {
      text = fs.readFileSync(path.join(local.dir!, devcontainerPath), "utf8");
    } catch {
      throw new Error(
        `fleet repo \`${id.slug}\`: no \`${devcontainerPath}\` in its checkout at ${local.label}: every fleet repo carries its dev-container file`,
      );
    }
  } else {
    const req = repoFetchRequest(
      {
        kind: "repo",
        owner: id.owner,
        repo: id.name,
        ref: sha,
        path: devcontainerPath,
      },
      opts.env,
    );
    try {
      text = await opts.fetchText(req.url, req.headers);
    } catch (e) {
      throw new Error(
        `fleet repo \`${id.slug}\`: no \`${devcontainerPath}\` at ref \`${repo.ref}\`${sha === repo.ref ? "" : ` (${sha})`} — every fleet repo carries its dev-container file at the pinned ref (${(e as Error).message})`,
      );
    }
  }
  // Its compose files, from where the file itself came from.
  const files = await loadComposeFiles(text, devcontainerPath, async (p) => {
    if (local) return localFile(path.join(local.dir!, p));
    const req = repoFetchRequest(
      { kind: "repo", owner: id.owner, repo: id.name, ref: sha, path: p },
      opts.env,
    );
    try {
      return await opts.fetchText(req.url, req.headers);
    } catch (e) {
      if (/\b404\b/.test((e as Error).message)) return null;
      throw new Error(
        `fleet repo \`${id.slug}\`: \`${p}\`, which its dev-container file names, could not be read (${(e as Error).message})`,
      );
    }
  });
  return {
    kind: "container",
    url: id.url,
    slug: id.slug,
    ref: repo.ref,
    sha,
    devcontainerPath,
    devcontainerText: text,
    devcontainer: applyAllow(
      opts.parseDevcontainer({
        text,
        slug: id.slug,
        sha,
        path: devcontainerPath,
        files,
        access: repo.access,
        url: id.url,
        ...(opts.hostRef !== undefined ? { hostRef: opts.hostRef } : {}),
        imageNamespace: opts.imageNamespace,
      }),
      repo.allow,
      id.slug,
    ),
    ...(repo.allow ? { allow: repo.allow } : {}),
    ...(opts.sshPort !== undefined ? { sshPort: opts.sshPort } : {}),
    ...(opts.sibling !== undefined ? { sibling: opts.sibling } : {}),
    ...(opts.isolated ? { isolated: true as const } : {}),
    ...(opts.start !== undefined ? { start: opts.start } : {}),
  };
}

/** Wraps a fetcher with a per-run, per-URL cache. Failures are NOT cached: a retry within the run gets a fresh answer. */
export function cachedFetch(
  fetchText: (url: string, headers: Record<string, string>) => Promise<string>,
  cache: Map<string, Promise<string>>,
): (url: string, headers: Record<string, string>) => Promise<string> {
  return (url, headers) => {
    const hit = cache.get(url);
    if (hit) return hit;
    const p = fetchText(url, headers).catch((e: unknown) => {
      cache.delete(url);
      throw e;
    });
    cache.set(url, p);
    return p;
  };
}

/** Load + validate + resolve a fleet file. Throws on the first failure with a message that names the file, the repo, the path and the ref. */
export async function readFleet(
  declared: Fleet,
  opts: FleetReadOptions,
): Promise<FleetRead> {
  const r = opts.resolvers ?? {};
  const env = r.env ?? process.env;
  const fetchText = cachedFetch(
    r.fetchText ?? defaultFetchText,
    opts.cache ?? new Map(),
  );
  const host =
    opts.host ??
    (await resolveFleetHost(declared, {
      baseDir: opts.baseDir,
      label: opts.label,
      resolvers: { ...r, fetchText },
    }));
  const parse = opts.parseDevcontainer ?? defaultParseDevcontainer;
  // `discover` rules become entries here, once, so everything below (ports,
  // the coordination space, the pod) sees one list.
  const expansion = await expandFleet(declared, {
    fetchText,
    env,
    retain: opts.retain,
  });
  const fleet = expansion.fleet;
  const only = opts.only?.map((o) => normaliseRepoUrl(o)?.slug ?? o);
  // Ports are positional over the WHOLE file (disabled and unselected
  // entries counted), so a read of one entry says the same port a read of
  // the fleet does.
  const sshPorts = fleet.pod ? assignSshPorts(fleet) : undefined;
  // A pod coordinates in ONE space, the coordination repository's (read
  // from the whole file, so an `only:` read of one member says the same).
  const space = fleet.pod ? coordinationRepo(fleet)?.name : undefined;
  const repos: FleetRepoResolved[] = [];
  const skipped: string[] = [];
  for (const repo of fleet.repos) {
    const slug = normaliseRepoUrl(repo.url)!.slug;
    if (only && !only.includes(slug)) continue;
    if (!repo.enabled) {
      skipped.push(slug);
      continue;
    }
    const discovered = expansion.sources.get(slug) === "discovered";
    const sshPort = sshPorts?.get(slug);
    const sibling =
      sshPort !== undefined ? (repo.pod?.sibling ?? true) : undefined;
    const isolated =
      sshPort !== undefined && isIsolatedEntry(repo)
        ? (true as const)
        : undefined;
    const start =
      sshPort !== undefined && isOnDemandEntry(repo)
        ? ("on-demand" as const)
        : undefined;
    try {
      const read = await readFleetRepo(repo, {
        fetchText,
        env,
        parseDevcontainer: parse,
        ...(typeof fleet.host === "string" ? { hostRef: fleet.host } : {}),
        imageNamespace: host.spec.image?.namespace,
        ...(sshPort !== undefined ? { sshPort } : {}),
        ...(sibling !== undefined ? { sibling } : {}),
        ...(isolated ? { isolated } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(opts.local ? { local: opts.local(repo) } : {}),
      });
      const owned = {
        ...(repo.owner ? { ...read, owner: repo.owner } : read),
        ...(discovered ? { source: "discovered" as const } : {}),
        ...(expansion.retained.has(slug) ? { retained: true as const } : {}),
      };
      repos.push(
        space
          ? entryWithTeamTools(withCoordinationSpace(owned, space), host.spec)
          : owned,
      );
    } catch (e) {
      // One unreadable repo (a ref that does not resolve, no dev-container
      // file at it) is THAT entry's error, carried as an invalid read so
      // `validate` still refuses the fleet and `fleet sync` still converges
      // every other repo's containers.
      const id = normaliseRepoUrl(repo.url)!;
      repos.push({
        kind: isWorkspaceEntry(repo) ? "workspace" : "container",
        url: id.url,
        slug,
        ref: repo.ref,
        sha: isSha(repo.ref) ? repo.ref : "",
        devcontainerPath: isWorkspaceEntry(repo)
          ? ""
          : (repo.devcontainer as string),
        devcontainerText: "",
        devcontainer: {
          status: "invalid",
          errors: [(e as Error).message],
          warnings: [],
        },
        ...(sshPort !== undefined ? { sshPort } : {}),
        ...(sibling !== undefined ? { sibling } : {}),
        ...(isolated ? { isolated } : {}),
        ...(repo.owner ? { owner: repo.owner } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(discovered ? { source: "discovered" as const } : {}),
        ...(expansion.retained.has(slug) ? { retained: true as const } : {}),
      });
    }
  }
  // The default layout, on purpose: this read is the pod's and the gateway's,
  // which plan from the fleet file alone and never read `workspace:`.
  const hq = hqAt(
    opts.baseDir,
    repos.map((r) => ({ url: r.url })),
  ).entry;
  return {
    fleet,
    host,
    repos,
    skipped,
    ...(fleet.pod ? { pod: fleet.pod } : {}),
    ...(expansion.discovery.length ? { discovery: expansion.discovery } : {}),
    ...(hq ? { hq } : {}),
  };
}

export async function readFleetFile(
  fleetPath: string,
  opts: Omit<FleetReadOptions, "baseDir" | "label"> & {
    /** A multi-host fleet: the host (a name from `hosts`) this read is for. */
    hostName?: string;
  } = {},
): Promise<FleetRead> {
  const abs = path.resolve(fleetPath);
  const read =
    opts.resolvers?.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const text = read(abs);
  const parsed = parseFleetText(text, abs);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const { hostName, ...readOpts } = opts;
  let fleet = parsed.fleet;
  if (isMultiHost(fleet))
    fleet = hostName
      ? fleetView(fleet, hostName)
      : opts.host
        ? fleetOneHost(fleet)
        : fleet;
  return readFleet(fleet, {
    ...readOpts,
    baseDir: path.dirname(abs),
    label: abs,
  });
}
