import { shellQuote } from "../host/converge.ts";
import type { PodPlan } from "../plan/plan.ts";
import type { ContainerDeps } from "./deps.ts";
import { departedHostnames, removeContainerDns } from "./dns.ts";
import { egressNetworkName } from "./egress.ts";
import {
  lockPreamble,
  purgeVolumesScript,
  traefikLeaveScript,
} from "./host-scripts.ts";
import type { PodInput } from "./container-input.ts";
import type { PodPaths } from "./layout.ts";
import { removePodDevices } from "./pod-devices.ts";
import { openPod, podComposeCmd } from "./pod-open.ts";
import { recordHostnames } from "./pod-record.ts";
import {
  egressSlotReleaseScript,
  parsePodState,
  POD_DIGEST_FN,
} from "./pod-state.ts";
import { podPublicHostnames } from "./routes.ts";
import { dq } from "./script-text.ts";
import { releaseLine } from "./sleep.ts";
import { renderPodTeardownSummary } from "./summary.ts";

export interface PodTeardownResult {
  pod: PodPlan;
  volumesRemoved: boolean;
  summary: string;
  concurrencyKey: string;
}

/**
 * The WHOLE pod comes down (`--entry` is refused by
 * `load-input.ts`). `compose down --remove-orphans` — with `-v` ONLY for a
 * purge, the one place it appears — then, for a teardown, an explicit
 * `docker volume rm` of the keys of every member whose ON-HOST
 * manifest.json says `teardown.preserveVolumes: false` (read from the
 * host, so a departed member's policy counts too); every pod file, the
 * routes and the record are removed; the lock file stays (it is the
 * flock).
 */
export function podTeardownScript(c: {
  paths: PodPaths;
  project: string;
  removeVolumes: boolean;
  /** The public names the plan holds: written into the record's `pendingPrune` beside every name the record itself holds. */
  hostnames?: readonly string[] | undefined;
  /**
   * Finishing a teardown a sync SAW half done: under the flock the record is read again, and a pod that is no
   * longer `tearing-down` (its developer finished it and provisioned again while the sync queued) is left
   * alone. Without it the script marks and removes whatever record it finds.
   */
  onlyIfTearingDown?: boolean | undefined;
}): string {
  const { paths, project } = c;
  const q = shellQuote;
  const v = c.removeVolumes ? " -v" : "";
  const parts = [lockPreamble(paths, c.removeVolumes ? "purge" : "teardown")];
  if (c.onlyIfTearingDown)
    parts.push(`# pod-teardown-only-if-tearing-down
if [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null || echo "")" != "tearing-down" ]; then
  echo "pod-teardown-skipped=${dq(project)} is no longer tearing down"
  exit 0
fi
`);
  parts.push(releaseLine(paths, project));
  // The record is read HERE, under the flock: what the engine removes
  // from DNS and the tailnet is what the host held when the pod came down, not
  // what an earlier read saw. A pod's record is then marked `tearing-down`
  // BEFORE anything is removed and kept until the engine has removed the names
  // and the device (`podTeardownFinishScript`), so a run that stops halfway is
  // finished by the next verb. A single container's or record-less layout has nothing to keep.
  parts.push(`${POD_DIGEST_FN}
if [ -f ${q(paths.record)} ]; then echo "pod-record-begin"; cat ${q(paths.record)}; echo; echo "pod-record-end"; fi
echo "pod-record-digest=$(pod_digest ${q(paths.record)})"
KEEP_RECORD=0
if [ -f ${q(paths.record)} ] && [ "$(jq -r '.v' ${q(paths.record)} 2>/dev/null || echo unreadable)" = 2 ]; then
  # In place (cat >), like every other write of this file: the containers bind-mount it.
  jq --argjson extra ${q(JSON.stringify([...(c.hostnames ?? [])]))} '.phase = "tearing-down" | .pod.dns.pendingPrune = ((.pod.dns.pendingPrune // []) + (.pod.dns.published // []) + [.repos[]? | select(.kind == "container") | .hostnames[]?] + $extra | unique)' ${q(paths.record)} > ${q(`${paths.record}.mark`)} && cat ${q(`${paths.record}.mark`)} > ${q(paths.record)} && rm -f ${q(`${paths.record}.mark`)} && KEEP_RECORD=1
fi
`);
  // The egress network too: Traefik sits on it while an isolated member
  // answers there (a no-op script line for every other pod).
  parts.push(traefikLeaveScript(project, [egressNetworkName(project)]));
  parts.push(`if [ -f ${q(paths.compose)} ]; then
  ${podComposeCmd(paths, project)} down --remove-orphans${v}
elif docker ps -a --filter ${q(`label=com.docker.compose.project=${project}`)} --format '{{.ID}}' | grep -q .; then
  docker compose -p ${q(project)} down --remove-orphans${v}
else
  echo "no pod found for project ${dq(project)}"
fi
`);
  if (c.removeVolumes) parts.push(purgeVolumesScript(project));
  else
    parts.push(`# A member whose own file opted out of preserving volumes (teardown.preserveVolumes: false) loses its keys — and only its.
# (jq's // operator also replaces false, so the opt-out is compared, not defaulted.)
for m in ${q(paths.dir)}/*/manifest.json; do
  [ -f "$m" ] || continue
  svc=$(basename "$(dirname "$m")")
  if [ "$(jq -r 'if .teardown.preserveVolumes == false then "false" else "true" end' "$m" 2>/dev/null || echo true)" = false ]; then
    for k in repo-data postgres-data ssh-keys docker-data redis-data s3-data; do
      docker volume rm ${q(`${project}_`)}"$svc-$k" >/dev/null 2>&1 && echo "removed volume ${dq(project)}_$svc-$k" || true
    done
    # Those of its compose file's services, by the name they all start with.
    for v in $(docker volume ls -q | grep -F ${q(`${project}_`)}"$svc-svc_" || true); do
      case "$v" in ${q(`${project}_`)}"$svc-svc_"*) docker volume rm "$v" >/dev/null 2>&1 && echo "removed volume $v" || true ;; esac
    done
  fi
done
`);
  // Every member directory and every stray staged file go — not only dirs
  // holding a manifest: a refused or failed provision may have left `.tmp`
  // files (0600, credential-bearing).
  parts.push(`rm -f ${q(paths.routes)} ${q(paths.routesTmp)} ${q(paths.netEnv)} ${q(paths.compose)}
[ "$KEEP_RECORD" = 1 ] || rm -f ${q(paths.record)}
rm -rf ${q(paths.routesDir)}
rm -f ${q(paths.dir)}/*.tmp ${q(paths.dir)}/*.tmp.sel ${q(`${paths.record}.mark`)}
for d in ${q(paths.dir)}/*/; do [ -d "$d" ] && rm -rf "$d" || true; done
rmdir ${q(paths.dir)} 2>/dev/null || true
`);
  // The proxy network's slot goes back to the host with the volumes; a
  // teardown keeps it, as it keeps them.
  if (c.removeVolumes) parts.push(egressSlotReleaseScript(paths, project));
  return parts.join("");
}

/**
 * A pod CLOSED: under the pod's flock every container of the project is stopped, and
 * nothing is removed (volumes, files, the record, the names, the device all stay), so the owner
 * being allowed again is one `provision` or the next sync away from a running pod. Safe to run
 * again: stopping a stopped pod is a no-op.
 */
export function podCloseScript(c: {
  paths: PodPaths;
  project: string;
}): string {
  const q = shellQuote;
  return `${lockPreamble(c.paths, "close")}${releaseLine(c.paths, c.project)}if [ -f ${q(c.paths.compose)} ]; then
  ${podComposeCmd(c.paths, c.project)} stop
  echo "pod-closed=${dq(c.project)}"
else
  echo "no pod found for project ${dq(c.project)}"
fi
`;
}

/**
 * The last step of a teardown or purge, after the engine removed the pod's DNS
 * names and its tailnet device: under the flock, the record a teardown marked
 * `tearing-down` goes, and with it the pod. A record that is not marked (a pod
 * provisioned again meanwhile) is left alone.
 */
export function podTeardownFinishScript(c: { paths: PodPaths }): string {
  const q = shellQuote;
  const { paths } = c;
  return `${lockPreamble(paths, "teardown")}if [ -f ${q(paths.record)} ] && [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null)" = tearing-down ]; then
  rm -f ${q(paths.record)}
  echo "pod-removed=1"
fi
rmdir ${q(paths.dir)} 2>/dev/null || true
`;
}

async function downPod(
  input: PodInput,
  deps: ContainerDeps,
  removeVolumes: boolean,
): Promise<PodTeardownResult> {
  const verb = removeVolumes ? "purge" : "teardown";
  const ctx = await openPod(input, deps, { verb });
  const { pod, paths, target } = ctx;
  const { spec } = input;
  deps.log(
    `${verb}: pod ${pod.project} (${pod.members.map((m) => m.service).join(", ")}; volumes ${removeVolumes ? "REMOVED" : "kept unless a member opted out"})`,
  );
  // The RECORD's names too: a member dropped by a denial or de-listed since
  // the last sync is not in the re-planned union, but its tagged names are
  // still the pod's — read before the script removes the record.
  const union = podPublicHostnames(pod);
  // The record is read by the teardown script itself, under the pod's flock,
  // so a provision that ran just before is in it.
  const state = parsePodState(
    await deps.ssh.run(
      target,
      podTeardownScript({
        paths,
        project: pod.project,
        removeVolumes,
        hostnames: union,
      }),
      { log: deps.log },
    ),
  );
  await removeContainerDns({
    spec,
    pod: { project: pod.project, zone: pod.zone, hostnames: union },
    prune: departedHostnames(recordHostnames(state.record), union),
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  // A device that is not removed keeps the record: it is where the id is kept, so the next run
  // (or the cron's fleet sync) finishes the removal instead of leaving a device nobody names.
  let deviceProblem: string | undefined;
  if (ctx.tailscale) {
    try {
      const r = await removePodDevices({
        spec,
        target,
        tailscale: ctx.tailscale,
        project: pod.project,
        hostname: pod.tailscaleHostname,
        record: state.record,
        deps,
      });
      if (r.failed.length)
        deviceProblem = `${r.failed.length} tailnet device(s) could not be removed`;
    } catch (e) {
      deviceProblem = `tailnet device removal failed (${(e as Error).message})`;
    }
  }
  if (deviceProblem) {
    deps.log(`::warning::${deviceProblem}`);
    throw new Error(
      `${verb} is not finished: ${deviceProblem}; the record of ${pod.tailscaleHostname} remains, run ${verb} again`,
    );
  }
  // Everything is gone: the record goes last. (A DNS removal that threw above
  // leaves it marked `tearing-down`: the next verb finishes the removal.)
  await deps.ssh.run(target, podTeardownFinishScript({ paths }), {
    log: deps.log,
  });
  return {
    pod,
    volumesRemoved: removeVolumes,
    summary: renderPodTeardownSummary({ pod, volumesRemoved: removeVolumes }),
    concurrencyKey: ctx.key,
  };
}

/** `teardown` keeps every volume except those of a member whose own file says `preserveVolumes: false`. */
export function teardownPod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodTeardownResult> {
  return downPod(input, deps, false);
}

/** `purge` removes every volume of the pod — the databases, the clones, the keys, the workspaces. */
export function purgePod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodTeardownResult> {
  return downPod(input, deps, true);
}
