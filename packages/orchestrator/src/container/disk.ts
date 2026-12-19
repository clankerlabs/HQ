import type { ContainerEngineId } from "../schema/host.js";
import { storageRootProbe } from "../runtime/compose/engine.js";

/**
 * Disk, seen and floored: the free space of the disk that holds the pods' volumes
 * (`diskFreeProbe`, read by every `provision` so `pods.minFreeGib` can refuse a new pod) and
 * each pod's volume usage (`diskScript`, read once by `fleet sync` and shown in its summary).
 * A quota that stops one pod from filling the disk for the others is a measured decision of its
 * own; until then the floor and the report are what there is.
 */

/** `disk-free-gib=<n>`: whole GiB free where docker keeps its volumes; nothing printed when it cannot be read. */
export function diskFreeProbe(engine?: ContainerEngineId): string {
  return `${storageRootProbe(engine)}; free=$(df -BG --output=avail "$ROOT" 2>/dev/null | tail -1 | tr -dc 0-9); [ -z "$free" ] || echo "disk-free-gib=$free"`;
}

/**
 * What the sync reads: the free space and the size of every volume, one `disk-volume=<name>:<KiB>`
 * line each. Read-only, niced so it does not compete with the pods, and never a reason to fail.
 */
export function diskScript(engine?: ContainerEngineId): string {
  return `${diskFreeProbe(engine)}
for d in "$ROOT"/volumes/*/_data; do
  [ -d "$d" ] || continue
  kb=$(nice -n 19 du -sxk "$d" 2>/dev/null | cut -f1)
  v=\${d#"$ROOT"/volumes/}; v=\${v%/_data}
  [ -z "$kb" ] || echo "disk-volume=$v:$kb"
done
echo "disk-done=1"
`;
}

export interface DiskReport {
  /** Whole GiB free, when the host could say. */
  freeGib: number | undefined;
  /** Volume usage in KiB by volume name (`<project>_<service>-<key>`). */
  volumes: Record<string, number>;
}

export function parseDisk(output: string): DiskReport {
  const free = /^disk-free-gib=(\d+)$/m.exec(output)?.[1];
  const volumes: Record<string, number> = {};
  for (const m of output.matchAll(/^disk-volume=(.+):(\d+)$/gm))
    volumes[m[1]!] = Number(m[2]);
  return { freeGib: free === undefined ? undefined : Number(free), volumes };
}

/** What one pod's volumes use, in MiB: the volumes named `<project>_…` (the underscore keeps `dev-al` apart from `dev-al-2`). */
export function podUsageMib(report: DiskReport, project: string): number {
  let kib = 0;
  for (const [name, size] of Object.entries(report.volumes))
    if (name.startsWith(`${project}_`)) kib += size;
  return Math.round(kib / 1024);
}

/** `850 MiB`, `3.4 GiB`. */
export function renderMib(mib: number): string {
  return mib >= 1024
    ? `${(mib / 1024).toFixed(1).replace(/\.0$/, "")} GiB`
    : `${mib} MiB`;
}
