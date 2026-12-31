import { messageOf } from "@clankerlabs/common/core/values";
import type { TailscaleClient } from "../providers/access/tailscale.ts";
import { shellQuote } from "../host/converge.ts";
import { type HostSpec, registrationWaits } from "../schema/host.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { ContainerDeps } from "./deps.ts";
import { podDeviceEffects, podDeviceStateOf } from "./pod-device-lifecycle.ts";
import {
  deviceClaimsScript,
  listContainerDevices,
  mintContainerAuthKey,
  NO_DEVICE_CLAIMS,
  parseDeviceClaims,
  removeContainerDevices,
  selectContainerDevices,
} from "./tailscale.ts";
import { VerifyError } from "./verify-result.ts";
import { parseTailscaleProbe, tailscaleProbeScript } from "./tailnet-probe.ts";

/** Re-authenticate the entrypoint-managed tailscaled process under `hostname` with a FRESH key. */
export function tailscaleRejoinScript(
  container: string,
  hostname: string,
  authKey: string,
): string {
  const c = shellQuote(container);
  // The key over stdin, never on the command line (`ps`, /proc/*/cmdline on
  // the host) — the same rule as `docker login`; `printf` is a builtin, so no
  // host process carries it, and tailscale's `file:` source reads the pipe.
  return `set -u
docker exec ${c} tailscale logout 2>/dev/null || true
printf '%s' ${shellQuote(authKey)} | docker exec -i ${c} tailscale up --auth-key=file:/dev/stdin --hostname=${shellQuote(hostname)} --accept-routes --accept-dns=false --stateful-filtering=false
sleep 5
`;
}

/** What the tailnet join check needs of a context — one container's or a pod's. */
export interface JoinContext {
  spec: HostSpec;
  target: SshTarget;
  tailscale: TailscaleClient;
  project: string;
  /** `false` for a pod's `net`, which runs no sshd (the members' sshds are on their own ports). */
  requireSshd?: boolean;
  /** The device id the pod's record holds: what a removal or a keep names before any name pattern does. */
  deviceId?: string | undefined;
}

/**
 * The device `hostname` is online as `container` (the single container's
 * `{project}-app-1`, a pod's `{project}-net-1`), or it is re-joined with a
 * fresh key. The state volume keeps the node key across recreates, so a
 * still-valid device reconnects as ITSELF (stable URL); only when it does
 * not come up under the rendered name is it re-authenticated through the
 * entrypoint-managed daemon — no key is written to any file.
 */
export async function ensureJoined(
  ctx: JoinContext,
  deps: ContainerDeps,
  container: string,
  hostname: string,
): Promise<{ deviceId: string | undefined }> {
  const probeOpts = { requireSshd: ctx.requireSshd ?? true };
  const probe = parseTailscaleProbe(
    await deps.ssh.run(ctx.target, tailscaleProbeScript(container, probeOpts)),
  );
  const candidates = await listContainerDevices(hostname, ctx.tailscale);
  // A `-N` registration is a duplicate of THIS pod only when no other pod's
  // record holds it (login `al-2`'s `dev-al-2` beside `dev-al`).
  const claims = candidates.some((d) => d.name.split(".")[0] !== hostname)
    ? parseDeviceClaims(
        await deps.ssh.run(
          ctx.target,
          deviceClaimsScript(ctx.spec, ctx.project),
        ),
      )
    : NO_DEVICE_CLAIMS;
  const devices = selectContainerDevices(hostname, candidates, claims);
  const exact = devices.filter((d) => d.name.split(".")[0] === hostname);
  const suffixed = devices.filter((d) => d.name.split(".")[0] !== hostname);
  const exactOnlineDevice = exact.find((d) => d.online === true);
  const exactOnline = exactOnlineDevice !== undefined;

  // A healthy exact-name container can keep its registration, but any
  // suffixed duplicate must go. The API's `online` field is authoritative
  // when it is present; older test/API responses without it remain
  // compatible with the remote probe.
  if (
    probe.online &&
    probe.hostname === hostname &&
    (exactOnline ||
      exact.some((d) => d.online === undefined) ||
      exact.length === 0)
  ) {
    if (
      suffixed.length &&
      podDeviceEffects(
        podDeviceStateOf({
          deviceId: ctx.deviceId,
          duplicates: suffixed.length,
        }),
        "duplicate_seen",
      ).includes("remove-duplicates")
    ) {
      const removed = await removeContainerDevices(hostname, ctx.tailscale, {
        log: deps.log,
        keep: (d) =>
          d.name.split(".")[0] === hostname || d.id === exactOnlineDevice?.id,
        claims,
      });
      if (removed.failed.length)
        throw new Error(
          `Tailscale duplicate cleanup failed for "${hostname}": could not remove ${removed.failed.map((d) => d.name).join(", ")}; the exact hostname cannot be guaranteed to resolve to the online device`,
        );
    }
    deps.log(
      `tailscale: ${container} is online as ${hostname} (local ${probe.ip}; API ${exactOnlineDevice?.addresses?.join(",") || "no address"}, last seen ${exactOnlineDevice?.lastSeen || "unknown"}) — keeping the existing device`,
    );
    return { deviceId: (exactOnlineDevice ?? exact[0])?.id };
  }
  deps.log(
    `tailscale: ${container} is not online as ${hostname} (hostname "${probe.hostname}", online ${probe.online}) — re-authenticating with a fresh key`,
  );
  // A device still registered under the name would make the re-join come
  // up as `hostname-1`; remove it first (exact match only, tailscale.ts).
  const removed = await removeContainerDevices(hostname, ctx.tailscale, {
    log: deps.log,
    deviceId: ctx.deviceId,
    claims,
  });
  if (removed.failed.length)
    throw new Error(
      `Tailscale duplicate cleanup failed for "${hostname}": could not remove ${removed.failed.map((d) => d.name).join(", ")}; the exact hostname cannot be guaranteed to resolve to the online device`,
    );
  const key = await mintContainerAuthKey(
    ctx.spec,
    ctx.tailscale,
    `orchestrator container ${ctx.project} re-join`,
  );
  await deps.ssh.run(
    ctx.target,
    tailscaleRejoinScript(container, hostname, key),
    { log: deps.log },
  );
  const joined = parseTailscaleProbe(
    await deps.ssh.run(ctx.target, tailscaleProbeScript(container, probeOpts)),
  );
  if (!joined.online || !joined.ip || joined.hostname !== hostname)
    throw new VerifyError(
      `Tailscale re-join failed for "${hostname}": ${container} is "${joined.hostname || "unnamed"}", online ${joined.online}, IP "${joined.ip || "none"}"; the exact hostname is not guaranteed to resolve to the online device`,
    );
  let lastDiagnostic =
    "the API does not show an online exact-name device after re-joining";
  const registration = ctx.spec.access.tailscale!.registration;
  const waits = registrationWaits(registration);
  for (let attempt = 1; attempt <= registration.attempts; attempt++) {
    try {
      const registered = await listContainerDevices(hostname, ctx.tailscale);
      const now = registered.find(
        (d) => d.name.split(".")[0] === hostname && d.online === true,
      );
      if (now) {
        deps.log(
          `tailscale: ${container} re-joined as ${hostname} (${joined.ip}) — exact hostname restored`,
        );
        return { deviceId: now.id };
      }
      lastDiagnostic =
        "the API does not show an online exact-name device after re-joining";
    } catch (e) {
      lastDiagnostic = `the API check failed: ${messageOf(e)}`;
    }
    deps.log(
      `tailscale: ${lastDiagnostic} for "${hostname}" (attempt ${attempt}/${registration.attempts})`,
    );
    if (attempt < registration.attempts) await deps.sleep(waits[attempt - 1]!);
  }
  throw new VerifyError(
    `Tailscale re-join verification failed for "${hostname}": ${lastDiagnostic} after ${registration.attempts} API checks; the exact hostname is not guaranteed to resolve to the online device`,
  );
}
