import { ActionNeededError } from "../action-needed.js";
import { shellQuote } from "../host/shell.js";
import type { ContainerDeps } from "./deps.js";
import type { PodPaths } from "./layout.js";
import { lockPreamble, openPod, type PodInput } from "./lifecycle.js";

/**
 * `pod storage remove`: the volumes a repository left in a pod when it was taken out of the fleet. A
 * pod keeps them on purpose (the repository may come back), so removing them is an ask of its own:
 * one repository, never one the pod still runs, and only after `remove <repository>` was typed.
 */

/** The volumes one repository of a pod can have: `<pod>_<service>-<key>`. */
export const MEMBER_VOLUME_KEYS = [
  "repo-data",
  "postgres-data",
  "ssh-keys",
  "docker-data",
  "redis-data",
  "s3-data",
] as const;

const MEMBER_VOLUME = new RegExp(`^(.+)-(?:${MEMBER_VOLUME_KEYS.join("|")})$`);

/** Every volume of the pod's project, one per line, then `storage-done=1`. Reads only. */
export function storageListScript(project: string): string {
  return `set -eu
docker volume ls -q --filter ${shellQuote(`label=com.docker.compose.project=${project}`)} | sed 's/^/storage=/'
echo storage-done=1
`;
}

/** The pod's volumes by the repository (service) they belong to; its shared ones are left out. */
export function parseStorage(
  output: string,
  project: string,
): Map<string, string[]> {
  if (!/^storage-done=1$/m.test(output))
    throw new Error(
      "pod storage: the host's answer ended before the last volume (no `storage-done=1`)",
    );
  const out = new Map<string, string[]>();
  for (const [, volume] of output.matchAll(/^storage=(\S+)$/gm)) {
    if (!volume!.startsWith(`${project}_`)) continue;
    const service = MEMBER_VOLUME.exec(volume!.slice(project.length + 1))?.[1];
    if (service) out.set(service, [...(out.get(service) ?? []), volume!]);
  }
  return out;
}

/**
 * Under the pod's lock, so no provision starts a container on them meanwhile: refused as a whole when
 * any container, running or stopped, mounts one of the volumes; else each is removed.
 */
export function storageRemoveScript(
  paths: PodPaths,
  volumes: readonly string[],
): string {
  const list = volumes.map(shellQuote).join(" ");
  return `${lockPreamble(paths, "pod storage remove")}for v in ${list}; do
  if [ -n "$(docker ps -aq --filter "volume=$v")" ]; then echo "storage-in-use=$v"; exit 0; fi
done
for v in ${list}; do
  docker volume rm "$v" >/dev/null
  echo "storage-removed=$v"
done
echo storage-done=1
`;
}

export interface StorageRemoval {
  pod: string;
  repository: string;
  removed: string[];
}

export async function removePodStorage(
  input: PodInput,
  deps: ContainerDeps,
  o: { repository: string; confirm?: string | undefined },
): Promise<StorageRemoval> {
  if (input.spec.transport.provider === "kube")
    throw new ActionNeededError(
      `pod storage remove: host ${input.spec.id} is a cluster, where a repository's storage is its volume claims: delete them there`,
    );
  // Opened as a sync is: only a person the fleet still allows acts on their pod.
  const { pod, paths, target } = await openPod(input, deps, { verb: "sync" });
  const { project } = pod;
  const service = o.repository.split("/").pop()!.toLowerCase();
  const fleet = new Set([
    ...input.pod.members.map((m) => m.service),
    ...pod.members.map((m) => m.service),
  ]);
  if (fleet.has(service))
    throw new ActionNeededError(
      `pod storage remove: ${service} is still in the fleet, so ${project} uses its storage; take it out of the fleet file and run \`hq fleet sync\` first`,
    );
  const held = parseStorage(
    await deps.ssh.run(target, storageListScript(project)),
    project,
  );
  const volumes = held.get(service);
  if (!volumes) {
    const left = [...held.keys()].filter((s) => !fleet.has(s)).sort();
    throw new ActionNeededError(
      `pod storage remove: ${project} holds no storage of ${service}; ${left.length ? `left by repositories no longer in the fleet: ${left.join(", ")}` : "no repository that left the fleet has any"}`,
    );
  }
  if (o.confirm?.trim() !== `remove ${service}`)
    throw new ActionNeededError(
      [
        `nothing removed: ${project} holds ${volumes.length} volume(s) of ${service}, and removing them deletes its files and databases, with no backup`,
        ...volumes.map((v) => `  ${v}`),
        `to delete them, add --confirm "remove ${service}"`,
      ].join("\n"),
    );
  const out = await deps.ssh.run(target, storageRemoveScript(paths, volumes), {
    log: deps.log,
  });
  const used = /^storage-in-use=(\S+)$/m.exec(out)?.[1];
  if (used)
    throw new ActionNeededError(
      `pod storage remove: a container still uses ${used}, so nothing was removed; run \`hq fleet sync\`, which takes the container away, and try again`,
    );
  if (!/^storage-done=1$/m.test(out))
    throw new Error(
      `pod storage remove: the host did not finish; run it again to remove what is left of ${service}`,
    );
  return {
    pod: project,
    repository: service,
    removed: [...out.matchAll(/^storage-removed=(\S+)$/gm)].map((m) => m[1]!),
  };
}

export function renderStorageRemoval(r: StorageRemoval): string {
  return [
    ...r.removed.map((v) => `removed ${v}`),
    `pod ${r.pod}: the storage of ${r.repository} is gone (${r.removed.length} volume(s))`,
  ].join("\n");
}
