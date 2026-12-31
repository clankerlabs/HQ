import type { FleetRead } from "../fleet/read.ts";
import type { PodMemberPlan, PodPlan, PodWorkspacePlan } from "../plan/plan.ts";
import {
  allowRefusal,
  allowViolations,
  type FleetAllow,
} from "../schema/allow.ts";
import type { HostSpec } from "../schema/host.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { PodMemberPaths } from "./layout.ts";

/** One container as the verbs receive it from the input loader (load-input.ts). */
export interface ContainerInput {
  manifest: ResolvedManifest;
  /** Absolute path of the manifest — `env.computed` scripts run relative to its directory. */
  manifestPath: string;
  spec: HostSpec;
  zone: string;
  user: string;
  /** Offboarding: the dispatcher removing `user`'s container (teardown/purge only; must be an org admin). */
  by?: string | undefined;
  /** Set when the manifest came from a FLEET entry: what was read, at which sha. */
  fleet?: FleetOrigin | undefined;
}

/** Where a fleet-provisioned container's manifest came from — recorded beside it on the host. */
export interface FleetOrigin {
  /** The fleet file (absolute, on the runner). */
  path: string;
  /** `owner/name`. */
  slug: string;
  url: string;
  /** As written in the fleet. */
  ref: string;
  /** What `ref` resolved to. */
  sha: string;
  devcontainerPath: string;
  /** What the fleet file grants this entry (`allow`); absent = nothing. Judged again by every verb that acts on the entry. */
  allow?: FleetAllow | undefined;
}

/**
 * A fleet MEMBER's manifest is the repository's, not the host owner's: every
 * request in it that reaches past the container (computed scripts on the
 * runner, stored secrets, a pull token, egress secrets, host resources) must
 * be inside what its fleet entry grants. The read already judged it; every
 * verb that acts on the entry judges it again here, so a manifest that
 * reached a verb by any other road is held to the same grant. A lone
 * container (no fleet) is its operator's own and is not judged.
 */
export function assertMemberAllowed(
  manifest: ResolvedManifest,
  fleet: FleetOrigin | undefined,
): void {
  if (!fleet) return;
  const problems = allowViolations(manifest, fleet.allow, fleet.slug, {
    declared: false,
  });
  if (problems.length) throw allowRefusal(fleet.slug, problems);
}

/**
 * The developer's POD as the verbs receive it from
 * `load-input.ts`: the fleet read it came from (re-planned once membership is
 * decided, `openPod`), the plan, every CANDIDATE member with its resolved
 * manifest, origin and on-host paths, and the flags only a provision reads.
 * `entry` is the slug `--entry` named — the member to select at provision,
 * the one member to sync, the member a `select` makes public.
 */
export interface PodInput {
  kind: "pod";
  read: FleetRead;
  pod: PodPlan;
  members: PodMemberInput[];
  workspaces: PodWorkspacePlan[];
  spec: HostSpec;
  zone: string;
  user: string;
  /** Offboarding: the dispatcher removing `user`'s pod (teardown/purge only; must be an org admin). */
  by?: string | undefined;
  /** The fleet file (absolute, on the runner). */
  fleetPath: string;
  entry?: string | undefined;
}

export interface PodMemberInput {
  plan: PodMemberPlan;
  manifest: ResolvedManifest;
  fleet: FleetOrigin;
  paths: PodMemberPaths;
}

export type VerbInput = ContainerInput | PodInput;

export function isPodInput(input: VerbInput): input is PodInput {
  return "kind" in input && input.kind === "pod";
}

/** `--by` is teardown/purge only: nobody provisions or syncs on another's behalf. */
export function assertNotOffboarding(input: VerbInput, verb: string): void {
  if (input.by && input.by !== input.user)
    throw new Error(
      `container ${verb} --by ${input.by}: only teardown and purge accept --by (offboarding); ${input.user} provisions their own container`,
    );
}
