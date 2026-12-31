import type { TailscaleClient } from "../providers/access/tailscale.ts";
import type { PodPlan } from "../plan/plan.ts";
import type { PodContext } from "./pod-open.ts";
import { ensureJoined } from "./tailnet-join.ts";
import type { HostSpec } from "../schema/host.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { ContainerDeps } from "./deps.ts";
import type { PodPaths } from "./layout.ts";
import { podDeviceEffects, podDeviceStateOf } from "./pod-device-lifecycle.ts";
import {
  type AnyContainerRecord,
  deviceIdFromRecord,
  podRecordPatchScript,
} from "./pod-record.ts";
import {
  type DeviceClaims,
  deviceClaimsScript,
  parseDeviceClaims,
  removeContainerDevices,
  type RemoveDevicesResult,
} from "./tailscale.ts";

/**
 * Remove a pod's tailnet device: the one its record names by id, and the duplicates of its own
 * name no OTHER pod's record holds (the claims are read from the host's records) — never a
 * device another pod owns, whatever its name looks like.
 */
export async function removePodDevices(c: {
  spec: HostSpec;
  target: SshTarget;
  tailscale: TailscaleClient;
  project: string;
  hostname: string;
  record: AnyContainerRecord | undefined;
  deps: Pick<ContainerDeps, "ssh" | "log">;
}): Promise<RemoveDevicesResult> {
  const claims: DeviceClaims = parseDeviceClaims(
    await c.deps.ssh.run(c.target, deviceClaimsScript(c.spec, c.project)),
  );
  // What the machine asks for when the pod goes: the recorded device by id, then the
  // duplicates of its own name.
  const deviceId = deviceIdFromRecord(c.record);
  const effects = podDeviceEffects(
    podDeviceStateOf({ deviceId, duplicates: 0 }),
    "pod_removed",
  );
  return removeContainerDevices(c.hostname, c.tailscale, {
    log: c.deps.log,
    deviceId: effects.includes("remove-by-id") ? deviceId : undefined,
    claims,
  });
}

/** After a verified join: the pod's device id goes into its record, once. */
async function recordDeviceId(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  paths: PodPaths,
  joined: string | undefined,
  recorded: string | undefined,
): Promise<void> {
  if (!joined || joined === recorded) return;
  await deps.ssh.run(
    target,
    podRecordPatchScript({
      paths,
      patch: { pod: { tailscaleDeviceId: joined } },
    }),
    { log: deps.log },
  );
}

/** The pod's `net` is online on the tailnet under its own name, and its record holds the device. */
export async function joinPod(c: {
  ctx: Pick<PodContext, "input" | "target" | "paths" | "tailscale">;
  pod: Pick<PodPlan, "project" | "net" | "tailscaleHostname">;
  record: AnyContainerRecord | undefined;
  deps: ContainerDeps;
}): Promise<void> {
  const { ctx, pod, deps } = c;
  if (!ctx.tailscale) return;
  const recorded = deviceIdFromRecord(c.record);
  const joined = await ensureJoined(
    {
      spec: ctx.input.spec,
      target: ctx.target,
      tailscale: ctx.tailscale,
      project: pod.project,
      requireSshd: false,
      deviceId: recorded,
    },
    deps,
    pod.net,
    pod.tailscaleHostname,
  );
  await recordDeviceId(deps, ctx.target, ctx.paths, joined.deviceId, recorded);
}
