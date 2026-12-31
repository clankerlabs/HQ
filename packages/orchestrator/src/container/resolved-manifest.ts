import type { ContainerPlan } from "../plan/plan.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";

/** The manifest as the entrypoint reads it: defaults filled, the two templated strings RENDERED. */
export function resolvedManifestFor(
  manifest: ResolvedManifest,
  plan: ContainerPlan,
): ResolvedManifest {
  const m = structuredClone(manifest);
  if (m.access.tailscale && plan.tailscaleHostname)
    m.access.tailscale.hostname = plan.tailscaleHostname;
  if (m.coordination && plan.coordination)
    m.coordination.actorLabel = plan.coordination.actorLabel;
  return m;
}
