import { tailscaleClient } from "../container/tailscale.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import {
  readTailnetPolicy,
  removeNamedDevices,
} from "../providers/access/tailscale.ts";
import type { HostSpec } from "../schema/host.ts";
import type { HostEngineDeps } from "./deps.ts";
import { openHostStack } from "./stack.ts";

/** Removes the named devices: what a run could not delete itself. */
export async function tailnetCleanup(
  spec: HostSpec,
  names: readonly string[],
  deps: HostEngineDeps,
): Promise<{ removed: string[]; failed: string[] }> {
  if (!usesPrivateNetwork(spec))
    throw new Error(`host ${spec.id} does not use Tailscale access`);
  if (!names.length) throw new Error("tailnet cleanup needs at least one name");
  const opened = await openHostStack(spec, deps);
  const result = await removeNamedDevices(
    names,
    tailscaleClient(spec, opened.secrets, deps.fetch)!,
    { log: deps.log },
  );
  return {
    removed: result.deleted.map((d) => d.name),
    failed: result.failed.map((d) => d.name),
  };
}

/** The live tailnet policy, read with the host's own OAuth client (`setup tailnet-policy --check`). */
export async function tailnetPolicyOf(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Record<string, unknown>> {
  if (!usesPrivateNetwork(spec))
    throw new Error(`host ${spec.id} does not use Tailscale access`);
  const opened = await openHostStack(spec, deps);
  return readTailnetPolicy(tailscaleClient(spec, opened.secrets, deps.fetch)!);
}
