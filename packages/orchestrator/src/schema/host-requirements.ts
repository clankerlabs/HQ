import type { HostSpec } from "./host.js";
import {
  machineProvider,
  type HostCapacity,
  type ServerSize,
} from "../providers/machine/index.js";

export { HETZNER_SERVER_TYPES } from "../providers/machine/hetzner-sizes.js";

/**
 * What the host can hold: what the SPEC states (`machine.capacity`, any
 * provider) wins; otherwise what the machine provider knows about the size the
 * spec names. Unknown: undefined, and the check says "cannot verify".
 */
function hostCapacity(host: HostSpec): HostCapacity | undefined {
  const stated = host.machine.capacity;
  if (stated)
    return {
      size: {
        cpus: stated.cpus,
        memory: stated.memoryGb,
        storage: stated.diskGb,
      },
      label: "stated capacity",
    };
  return machineProvider(host).capacity(host);
}

/** The host's memory in GiB, from its stated capacity or what its machine provider knows; `undefined` when neither does. */
export function hostCapacityGib(host: HostSpec): number | undefined {
  return hostCapacity(host)?.size.memory;
}

/** The host's processor count, from its stated capacity or what its machine provider knows (this machine reads its own); `undefined` when neither does. */
export function hostCapacityCpus(host: HostSpec): number | undefined {
  return hostCapacity(host)?.size.cpus;
}

/**
 * `hostRequirements` (devcontainer.json) checked against the HOST SPEC's
 * server type at validate time (a requirement the server type exceeds is
 * refused). The spec's shape: `cpus` (a count), `memory` / `storage`
 * (`"4gb"`-style strings: tb, gb, mb, kb), `gpu` (bool | "optional" |
 * `{cores, memory}`).
 *
 * The host's size comes from `hostCapacity`: the spec's own
 * `machine.capacity` (any provider), else what the machine provider knows
 * about the size the spec names. It is deliberately a WARNING, not a refusal,
 * when the size is unknown: a stale table must never refuse a container that
 * would have fit, so an unknown size says "cannot verify" and the provision
 * proceeds. Exceeding a KNOWN size is refused — the container would be
 * scheduled onto a box that cannot hold it.
 */
export interface HostRequirements {
  cpus?: number | undefined;
  memory?: string | undefined;
  storage?: string | undefined;
  gpu?: boolean | "optional" | { cores?: number; memory?: string } | undefined;
}

const SIZE = /^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb)$/i;
const UNIT_GIB: Record<string, number> = {
  tb: 1024,
  gb: 1,
  mb: 1 / 1024,
  kb: 1 / (1024 * 1024),
};

/** `"4gb"` → GiB; throws on anything the spec does not allow. */
function parseSize(s: string, field: string): number {
  const m = SIZE.exec(s.trim());
  if (!m)
    throw new Error(
      `\`hostRequirements.${field}\` must be a size like \`4gb\` (tb, gb, mb, kb) — got \`${s}\``,
    );
  return Number(m[1]) * UNIT_GIB[m[2]!.toLowerCase()]!;
}

/** Is `raw` shaped like the spec's `hostRequirements`? Returns the errors, empty when it is. */
export function hostRequirementsShapeErrors(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return ["`hostRequirements` must be an object"];
  const errors: string[] = [];
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r))
    if (!["cpus", "memory", "storage", "gpu"].includes(k))
      errors.push(
        `\`hostRequirements.${k}\` is not a spec field (cpus, memory, storage, gpu)`,
      );
  if (
    r.cpus !== undefined &&
    !(Number.isInteger(r.cpus) && (r.cpus as number) > 0)
  )
    errors.push("`hostRequirements.cpus` must be a positive integer");
  for (const k of ["memory", "storage"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== "string") {
      errors.push(
        `\`hostRequirements.${k}\` must be a size string like \`4gb\``,
      );
      continue;
    }
    try {
      parseSize(r[k], k);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return errors;
}

export interface HostRequirementsVerdict {
  errors: string[];
  warnings: string[];
}

/**
 * Compare a repo's `hostRequirements` with the host it would land on. Pure:
 * the reader calls it once it has both, and the tests feed it pairs.
 */
export function checkHostRequirements(
  req: HostRequirements,
  host: HostSpec,
): HostRequirementsVerdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (req.gpu === true || (typeof req.gpu === "object" && req.gpu !== null))
    errors.push(
      `\`hostRequirements.gpu\` is refused: the factory's machine providers have no GPU hosts (\`"optional"\` is accepted and ignored)`,
    );

  const wants = {
    cpus: req.cpus,
    memory:
      req.memory === undefined ? undefined : parseSize(req.memory, "memory"),
    storage:
      req.storage === undefined ? undefined : parseSize(req.storage, "storage"),
  };
  if (
    wants.cpus === undefined &&
    wants.memory === undefined &&
    wants.storage === undefined
  )
    return { errors, warnings };

  const cap = hostCapacity(host);
  if (!cap) {
    warnings.push(
      machineProvider(host).capacityHint(host) ??
        `hostRequirements cannot be verified against host \`${host.id}\`: \`machine.provider: ${host.machine.provider}\` names no server size the engine knows — state it under \`machine.capacity\``,
    );
    return { errors, warnings };
  }
  const { size, label: type } = cap;
  const exceed = (field: keyof ServerSize, want: number, unit: string) =>
    errors.push(
      `\`hostRequirements.${field}: ${field === "cpus" ? want : `${want}${unit}`}\` exceeds host \`${host.id}\`'s ${type} (${size[field]}${unit === "" ? " vCPU" : unit}) — pick a host that fits, or lower the requirement`,
    );
  if (wants.cpus !== undefined && wants.cpus > size.cpus)
    exceed("cpus", wants.cpus, "");
  if (wants.memory !== undefined && wants.memory > size.memory)
    exceed("memory", wants.memory, "gb");
  if (wants.storage !== undefined && wants.storage > size.storage)
    exceed("storage", wants.storage, "gb");
  return { errors, warnings };
}

// ── the pod ────────────────────────────────────────────────────

export interface PodHostRequirements {
  /** The members' `cpus`/`memory`/`storage` added up (GiB rendered as `Ngb`); absent when no member declares any. */
  sum?: HostRequirements | undefined;
  /** Which members contributed, for the message. */
  from: string[];
  warnings: string[];
}

/**
 * A developer's pod runs EVERY member at once (both containers keep
 * running; only the route moves), so what the host must hold is the SUM of
 * the members' `hostRequirements`, not the largest. Each member was already
 * checked alone (`checkHostRequirements` — exceeding on its own is a
 * refusal); the sum over the host is a WARNING: a
 * second developer's pod, or the next repo added to the fleet, is what
 * tips a host over, and the fix is a bigger `serverType`, not a refused
 * fleet. Phase 2's `strict` knob turns it into a refusal.
 */
export function sumPod(
  members: readonly {
    slug: string;
    req?: HostRequirements | undefined;
  }[],
  host: HostSpec,
): PodHostRequirements {
  const from: string[] = [];
  let cpus: number | undefined;
  let memory: number | undefined;
  let storage: number | undefined;
  for (const m of members) {
    const r = m.req;
    if (!r || (r.cpus === undefined && !r.memory && !r.storage)) continue;
    from.push(m.slug);
    if (r.cpus !== undefined) cpus = (cpus ?? 0) + r.cpus;
    if (r.memory) memory = (memory ?? 0) + parseSize(r.memory, "memory");
    if (r.storage) storage = (storage ?? 0) + parseSize(r.storage, "storage");
  }
  if (from.length === 0) return { from, warnings: [] };
  const sum: HostRequirements = {
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memory !== undefined ? { memory: `${trim(memory)}gb` } : {}),
    ...(storage !== undefined ? { storage: `${trim(storage)}gb` } : {}),
  };
  const warnings: string[] = [];
  const cap = hostCapacity(host);
  if (!cap) return { sum, from, warnings }; // the per-member check already said "cannot verify"
  const { size, label: type } = cap;
  const over: string[] = [];
  if (cpus !== undefined && cpus > size.cpus)
    over.push(`${cpus} vCPU (host: ${size.cpus})`);
  if (memory !== undefined && memory > size.memory)
    over.push(`${trim(memory)}gb memory (host: ${size.memory}gb)`);
  if (storage !== undefined && storage > size.storage)
    over.push(`${trim(storage)}gb storage (host: ${size.storage}gb)`);
  if (over.length)
    warnings.push(
      `the pod's members [${from.join(", ")}] together ask for ${over.join(", ")} — more than host \`${host.id}\`'s ${type}; every member runs at once, so a developer's pod may not fit: pick a bigger server type or lower a member's \`hostRequirements\``,
    );
  return { sum, from, warnings };
}

function trim(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, "");
}
