import { createHash } from "node:crypto";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import type { ResolvedCache } from "../schema/cache.js";
import { normaliseRepoUrl } from "../schema/fleet.js";
import { shellQuote } from "../host/shell.js";
import { CACHE_VOLUME_PREFIX } from "../runtime/compose/names.js";
import type { PodMemberCache } from "../pod/build.js";
import type { HostSpec } from "../schema/host.js";
import {
  openHostStack,
  resolveSshTarget,
  targetFromOutputs,
} from "../host/engine.js";
import type { ContainerDeps } from "./deps.js";

/**
 * CACHE VOLUMES (schema/cache.ts): where a pod member's package-manager cache lives on the
 * host, and how the engine names, creates and prunes those volumes.
 *
 * A cache volume is the HOST's, not a pod's: every pod on the host that holds the repository
 * at the same lockfile mounts the same one, so it is named from what makes its bytes usable
 * — the repository, the processor architecture, the manager, and the lockfile's path and
 * content — and never from a person or a project. The name carries a hash of all of those
 * (two repositories with one name under two owners, or two lockfiles, never meet in one
 * volume), and labels carry each in the clear for `docker volume ls`.
 *
 * The pod's model carries each volume with its labels (`PodModel.shared`), and the runtime
 * DECLARES it: the pod's stage on a host whose runtime is declared (a Docker volume resource kept
 * when the stage is removed), the compose document on a server (compose makes the volume when it is
 * absent and joins it when another pod made it). No script makes one. `container cache prune`
 * removes every one no container uses. A volume in use is never removed: the runtime refuses it.
 */

/** The label every cache volume carries, and what the prune selects by. */
export const CACHE_LABEL = "net.clanker.factory/cache";

/** The host's processor architecture, as Docker reports it. */
export const ARCH_PROBE = `docker info --format '{{.Architecture}}'`;

/** The architectures a cache is keyed by, in the image platforms' own names. */
type CacheArch = "amd64" | "arm64";

/** `docker info`'s architecture as the platform name images use; anything else is refused, never guessed. */
export function parseArch(output: string): CacheArch {
  const a = output.trim();
  if (a === "x86_64" || a === "amd64") return "amd64";
  if (a === "aarch64" || a === "arm64") return "arm64";
  throw new Error(
    `cache: the host reports its architecture as \`${a.slice(0, 40)}\`, which no cache volume is keyed by (amd64 or arm64)`,
  );
}

/** What makes a cache volume's bytes usable, and so its identity. */
interface CacheKey {
  /** `owner/name`. */
  slug: string;
  manager: string;
  arch: CacheArch;
  /** Relative to the repository. */
  lockfile: string;
  /** The lockfile's content, sha256 in hex. */
  lockSha256: string;
}

/**
 * The volume's name: readable at the front (`hq-cache-<repo>-<manager>-<arch>`), and a hash of
 * the whole key at the end, which is what keeps two keys apart.
 */
export function cacheVolumeName(k: CacheKey): string {
  const repo = (k.slug.split("/")[1] ?? k.slug)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        k.slug.toLowerCase(),
        k.manager,
        k.arch,
        k.lockfile,
        k.lockSha256,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return `${CACHE_VOLUME_PREFIX}${repo || "repo"}-${k.manager}-${k.arch}-${id}`;
}

/** The labels a cache volume is created with: what it is for, in the clear. */
function cacheLabels(k: CacheKey): Record<string, string> {
  return {
    [CACHE_LABEL]: "1",
    [`${CACHE_LABEL}.repository`]: k.slug,
    [`${CACHE_LABEL}.manager`]: k.manager,
    [`${CACHE_LABEL}.arch`]: k.arch,
    [`${CACHE_LABEL}.lockfile`]: k.lockfile,
    [`${CACHE_LABEL}.lockfile-sha256`]: k.lockSha256,
  };
}

/** A member's cache volume and the labels it is made with: the pod's model declares it (a stage resource, or compose's own). */
export interface CacheVolume extends PodMemberCache {
  labels: Record<string, string>;
}

/**
 * A file of the repository at a commit, through the contents API (raw), with the token a
 * private repository needs. `undefined` when the commit has no such file.
 */
export async function repoFileAt(
  repoUrl: string,
  sha: string,
  rel: string,
  deps: { fetch: FetchLike; env: NodeJS.ProcessEnv },
): Promise<{ status: number; text?: string | undefined }> {
  const id = normaliseRepoUrl(repoUrl);
  if (!id) throw new Error(`${repoUrl}: not a GitHub URL`);
  const url = `https://api.github.com/repos/${encodeURIComponent(id.owner)}/${encodeURIComponent(id.name)}/contents/${rel.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(sha)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (deps.env.FACTORY_GITHUB_TOKEN)
    headers.Authorization = `Bearer ${deps.env.FACTORY_GITHUB_TOKEN}`;
  const res = await deps.fetch(url, { headers });
  if (res.status !== 200) return { status: res.status };
  return { status: 200, text: await res.text() };
}

/**
 * The cache volumes of one member: each declared cache's lockfile read at the commit the pod
 * runs (`fleet.sha`) and hashed. A lockfile the commit does not have refuses the provision:
 * a cache keyed by nothing would be shared by every install of the repository, whatever it
 * installs.
 */
export async function memberCacheVolumes(
  caches: readonly ResolvedCache[] | undefined,
  fleet: { url: string; slug: string; sha: string },
  arch: CacheArch,
  deps: {
    fetch: FetchLike;
    env: NodeJS.ProcessEnv;
    log: (line: string) => void;
  },
): Promise<CacheVolume[]> {
  const out: CacheVolume[] = [];
  for (const c of caches ?? []) {
    const file = await repoFileAt(fleet.url, fleet.sha, c.lockfile, deps);
    if (file.text === undefined)
      throw new Error(
        `cache: ${fleet.slug}@${fleet.sha.slice(0, 12)} has no \`${c.lockfile}\` (HTTP ${file.status}${file.status === 404 ? "; a private repository needs FACTORY_GITHUB_TOKEN" : ""}) — the ${c.manager} cache is keyed by it; commit the lockfile, or name it with \`cache.${c.manager}.lockfile\``,
      );
    const key: CacheKey = {
      slug: fleet.slug,
      manager: c.manager,
      arch,
      lockfile: c.lockfile,
      lockSha256: createHash("sha256").update(file.text).digest("hex"),
    };
    const volume = cacheVolumeName(key);
    deps.log(
      `cache: ${fleet.slug} keeps ${c.manager}'s cache on ${volume} (${c.lockfile} at ${fleet.sha.slice(0, 12)})`,
    );
    out.push({
      manager: c.manager,
      volume,
      path: c.path,
      labels: cacheLabels(key),
    });
  }
  return out;
}

/**
 * `container cache prune`: removes every cache volume no container uses (a running or stopped
 * container that mounts one keeps it). One line per volume: `cache-removed=<name>` or
 * `cache-kept=<name>`, then `cache-done=1`.
 */
export function cachePruneScript(): string {
  return `set -eu
for v in $(docker volume ls -q --filter ${shellQuote(`label=${CACHE_LABEL}=1`)}); do
  if [ -n "$(docker ps -aq --filter "volume=$v")" ]; then
    echo "cache-kept=$v"
  elif docker volume rm "$v" >/dev/null 2>&1; then
    echo "cache-removed=$v"
  else
    echo "cache-kept=$v"
  fi
done
echo cache-done=1
`;
}

export function parseCachePrune(output: string): {
  removed: string[];
  kept: string[];
} {
  if (!/^cache-done=1$/m.test(output))
    throw new Error(
      "cache prune: the host's answer ended before the last volume (no `cache-done=1`)",
    );
  const pick = (k: string) =>
    [...output.matchAll(new RegExp(`^${k}=(\\S+)$`, "gm"))].map((m) => m[1]!);
  return { removed: pick("cache-removed"), kept: pick("cache-kept") };
}

/**
 * `container cache prune --host <id>`: every cache volume of the host that no container
 * uses, removed. Safe whenever it runs: a pod keeps the volumes it mounts, and a removed one
 * costs the next pod one install from the network.
 */
export async function pruneCacheVolumes(
  spec: HostSpec,
  deps: ContainerDeps,
): Promise<{ host: string; removed: string[]; kept: string[] }> {
  const opened = await openHostStack(spec, deps);
  const t = targetFromOutputs(spec, await opened.stack.outputs());
  const { target } = await resolveSshTarget(spec, deps, opened.secrets, t);
  const r = parseCachePrune(
    await deps.ssh.run(target, cachePruneScript(), { log: deps.log }),
  );
  return { host: spec.id, ...r };
}

export function renderCachePrune(r: {
  host: string;
  removed: string[];
  kept: string[];
}): string {
  return [
    ...r.removed.map((v) => `removed ${v}`),
    ...r.kept.map((v) => `kept ${v} (a container uses it)`),
    `host ${r.host}: ${r.removed.length} cache volume(s) removed, ${r.kept.length} in use`,
  ].join("\n");
}
