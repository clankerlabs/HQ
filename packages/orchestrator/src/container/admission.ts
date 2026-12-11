import { hostCapacityGib } from "../schema/host-requirements.js";
import type { HostSpec } from "../schema/host.js";

/**
 * What a host admits (`pods` in the host spec): `provision` of a NEW
 * pod is refused when the host already holds `pods.max`, or when the memory
 * ceilings of every pod, this one included, would pass `pods.memoryOvercommit`
 * times the host's memory. A ceiling is a limit and not a reservation, so the
 * factor is the owner's to choose; the arithmetic is here so it is one command
 * (`plan host <id> --pods <n>`) and not a guess.
 *
 * `pods.minFreeGib` is the floor of free disk under the pods' volumes. A pod that already exists is never refused its own `provision`: the host
 * cannot be over what it already holds by taking the same pod again.
 */

const GIB_PER_MIB = 1 / 1024;

/** `3g` / `2048m` (the shape `pod.limits.memory` takes) in MiB. */
export function memoryToMib(size: string): number {
  const m = /^([1-9][0-9]*)([mg])$/.exec(size);
  if (!m) throw new Error(`not a memory size: ${JSON.stringify(size)}`);
  return Number(m[1]) * (m[2] === "g" ? 1024 : 1);
}

export interface PodShape {
  /** Members that run (containers, not workspace clones). */
  members: number;
  /** `pod.limits.memory`, when the fleet names it. */
  memberMemory?: string | undefined;
  /** What the pod holds beside its members, in MiB (`podFixedMemoryMib`). */
  fixedMib: number;
}

/** The memory ceilings of one pod, in GiB; `undefined` when members have no ceiling to add up. */
export function podCeilingGib(shape: PodShape): number | undefined {
  if (!shape.memberMemory) return undefined;
  return (
    (memoryToMib(shape.memberMemory) * shape.members + shape.fixedMib) *
    GIB_PER_MIB
  );
}

const trim = (n: number) =>
  Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");

/**
 * The refusal for the (`existing` + 1)th pod, or `undefined` when it fits. Both
 * numbers are named so the owner sees which to change.
 */
export function admitNewPod(
  host: HostSpec,
  shape: PodShape,
  existing: number,
  freeGib?: number,
): string | undefined {
  const pods = host.pods;
  if (!pods) return undefined;
  if (
    pods.minFreeGib !== undefined &&
    freeGib !== undefined &&
    freeGib < pods.minFreeGib
  )
    return `host ${host.id} has ${freeGib} GiB free on the disk that holds the pods' volumes and \`pods.minFreeGib\` is ${pods.minFreeGib} — free space (purge a pod that is no longer used), or grow the disk, or lower \`pods.minFreeGib\` in hosts/${host.id}.yml`;
  if (pods.max !== undefined && existing + 1 > pods.max)
    return `host ${host.id} already holds ${existing} pod(s) and \`pods.max\` is ${pods.max}: this one would be the ${existing + 1}th — raise \`pods.max\` in hosts/${host.id}.yml (and the server's size with it), put the pod on another host, or purge one that is no longer used`;
  if (pods.memoryOvercommit !== undefined) {
    const capacity = hostCapacityGib(host);
    const one = podCeilingGib(shape);
    if (capacity !== undefined && one !== undefined) {
      const total = (existing + 1) * one;
      const allowed = capacity * pods.memoryOvercommit;
      if (total > allowed + 1e-9)
        return `the memory ceilings of ${existing + 1} pods would add up to ${trim(total)} GiB (${trim(one)} GiB each), but host ${host.id} (${trim(capacity)} GiB) admits ${trim(allowed)} GiB at \`pods.memoryOvercommit: ${pods.memoryOvercommit}\` — lower \`pod.limits.memory\`, raise \`pods.memoryOvercommit\` or the server's size, or purge a pod that is no longer used`;
    }
  }
  return undefined;
}

/**
 * `plan host <id> --pods <n>`: what `n` pods of this shape need against what the
 * host has, as lines to print. The overcommit shown is the spec's own, or 1 (no
 * overcommit) so the first line is the strict one.
 */
export function sizePods(host: HostSpec, shape: PodShape, n: number): string[] {
  const capacity = hostCapacityGib(host);
  const one = podCeilingGib(shape);
  const lines = [
    `${n} pod(s) of this shape on host ${host.id}${capacity !== undefined ? ` (${trim(capacity)} GiB of memory)` : " (its memory is not known: set compute.capacity)"}:`,
  ];
  if (one === undefined) {
    lines.push(
      "  the fleet names no `pod.limits.memory`, so there is no ceiling to add up",
    );
  } else {
    const total = n * one;
    lines.push(
      `  ${shape.members} member(s) at ${shape.memberMemory} plus ${shape.fixedMib} MiB of the pod's own containers = ${trim(one)} GiB of ceilings a pod, ${trim(total)} GiB for ${n}`,
    );
    if (capacity !== undefined) {
      const factor = host.pods?.memoryOvercommit;
      const strict = capacity;
      lines.push(
        total <= strict
          ? `  fits with no overcommit (${trim(strict - total)} GiB to spare)`
          : `  does not fit without overcommit: ${trim(total - strict)} GiB over; it needs \`pods.memoryOvercommit: ${trim(Math.ceil((total / capacity) * 10) / 10)}\` or more`,
      );
      if (factor !== undefined)
        lines.push(
          total <= capacity * factor + 1e-9
            ? `  admitted at \`pods.memoryOvercommit: ${factor}\``
            : `  NOT admitted at \`pods.memoryOvercommit: ${factor}\` (${trim(total - capacity * factor)} GiB over what it allows)`,
        );
    }
  }
  const max = host.pods?.max;
  lines.push(
    max === undefined
      ? "  `pods.max` is not set: no count ceiling"
      : n <= max
        ? `  within \`pods.max: ${max}\``
        : `  past \`pods.max: ${max}\` by ${n - max}`,
  );
  return lines;
}
