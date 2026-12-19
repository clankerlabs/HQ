import { z } from "zod";
import { RelativePath } from "./safe.js";

/**
 * `cache` — the package managers whose download cache a pod member keeps on a CACHE VOLUME:
 * a named volume of the host, one per repository, processor architecture, package manager and
 * lockfile content, mounted at `/var/cache/hq/<manager>` (outside the clone) in every pod on the
 * host that holds the repository at that lockfile. The second pod of a repository installs from
 * what the first one downloaded.
 *
 * A cache volume holds speed only: nothing in it is the work, a secret or a result, and deleting
 * it (`container cache prune`) costs one slower install. A changed lockfile is a new volume, so
 * an old one is never read for a lockfile it was not filled for; the one left behind is what the
 * prune removes once no container uses it.
 *
 * The table is the one place a manager is described: its lockfile, the environment names
 * that point the manager at the mount, and the fixed settings it needs beside them (`extra`);
 * all of them are written into the member's env file, which every hook, window and shell
 * sources. pnpm reads `npm_config_store_dir` up to its version 10 and `pnpm_config_store_dir`
 * from 11 on, and the pnpm a pod runs is the one the repository pins, so both names are
 * written. A store on another filesystem than the clone is copied from, never hard-linked:
 * still no download. uv tries a hard link first and warns on every install when it fails, so
 * it is told to copy (`UV_LINK_MODE=copy`).
 */
const CACHE_MANAGERS = {
  pnpm: {
    lockfile: "pnpm-lock.yaml",
    env: ["npm_config_store_dir", "pnpm_config_store_dir"],
    extra: {},
  },
  npm: { lockfile: "package-lock.json", env: ["npm_config_cache"], extra: {} },
  uv: {
    lockfile: "uv.lock",
    env: ["UV_CACHE_DIR"],
    extra: { UV_LINK_MODE: "copy" },
  },
} as const satisfies Record<
  string,
  { lockfile: string; env: string[]; extra: Record<string, string> }
>;

/** Every env name a manager's cache sets: the ones that point at the mount, then its `extra`. */
export function cacheEnvNames(manager: CacheManager): string[] {
  const m = CACHE_MANAGERS[manager];
  return [...m.env, ...Object.keys(m.extra)];
}

export type CacheManager = keyof typeof CACHE_MANAGERS;

/** Where a manager's cache volume is mounted in a member: beside nothing the repository owns. */
const CACHE_ROOT = "/var/cache/hq";

function cacheMountPath(manager: CacheManager): string {
  return `${CACHE_ROOT}/${manager}`;
}

const CacheEntry = z
  .object({
    lockfile: RelativePath.optional().describe(
      "The lockfile whose content keys the volume, relative to the repository (default: the manager's own, at the root).",
    ),
  })
  .strict();

const entry = (manager: CacheManager) =>
  CacheEntry.optional().describe(
    `Keep ${manager}'s cache on a volume keyed by \`${CACHE_MANAGERS[manager].lockfile}\` (\`{}\` for the default lockfile).`,
  );

/** `cache` — shared verbatim by the normalized config and `customizations.orchestrator`. */
export const Cache = z
  .object({
    pnpm: entry("pnpm"),
    npm: entry("npm"),
    uv: entry("uv"),
  })
  .strict();

export const CACHE_DESCRIPTION =
  "Package-manager caches kept on a volume of the host, keyed by the repository, the architecture, the manager and the lockfile's content, and mounted outside the clone at `/var/cache/hq/<manager>` (a POD only, never an isolated member, and only when the fleet entry grants `allow.cache`). Every pod on the host that holds the repository at the same lockfile shares it, so the second one installs from what the first downloaded. The volume is writable from every one of those pods and the managers install from it without checking it again, so whoever holds one can put code in it that runs in the others. Holds no work, secret or result: safe to delete (`container cache prune`).";

/**
 * Why an isolated member (`repos[].pod.isolated`) never mounts a cache: it is the sandbox for
 * work that is not trusted, and a shared cache is writable from every pod that holds the
 * repository and installed from unchecked — what it wrote would run in everyone else's pod.
 */
export const ISOLATED_CACHE_REFUSAL =
  "`cache` cannot be kept by an isolated member (`pod.isolated`): its volume is shared, writable, with every pod on the host that holds the repository, and the package managers install from it without checking it again, so what the isolated member wrote there would run in every other pod — drop `cache` from its file, or drop `pod.isolated`";

/** One cache as the resolved manifest carries it: the entrypoint makes `path` the repository user's. */
export interface ResolvedCache {
  manager: CacheManager;
  /** Relative to the repository. */
  lockfile: string;
  /** Absolute, inside the container (`cacheMountPath`). */
  path: string;
}

/** The written block as the resolved list, in the table's order. */
export function resolveCache(
  block: z.output<typeof Cache> | undefined,
): ResolvedCache[] | undefined {
  if (!block) return undefined;
  const out: ResolvedCache[] = [];
  for (const manager of Object.keys(CACHE_MANAGERS) as CacheManager[]) {
    const e = block[manager];
    if (!e) continue;
    out.push({
      manager,
      lockfile: e.lockfile ?? CACHE_MANAGERS[manager].lockfile,
      path: cacheMountPath(manager),
    });
  }
  return out.length ? out : undefined;
}

/** The env file entries of a member's caches: each manager's names point at its mount, then its `extra`. */
export function cacheEnv(
  caches: readonly ResolvedCache[] | undefined,
): { name: string; value: string }[] {
  return (caches ?? []).flatMap((c) => {
    const m = CACHE_MANAGERS[c.manager];
    return [
      ...m.env.map((name) => ({ name, value: c.path })),
      ...Object.entries(m.extra).map(([name, value]) => ({ name, value })),
    ];
  });
}
