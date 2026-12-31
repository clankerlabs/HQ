import { shellQuote } from "../host/converge.ts";
import type { PodPlan } from "../plan/plan.ts";
import type { ContainerDeps } from "./deps.ts";
import { publishContainerDns } from "./dns.ts";
import { lockPreamble, passthroughWords, word } from "./host-scripts.ts";
import { assertNotOffboarding, type PodInput } from "./container-input.ts";
import type { PodPaths } from "./layout.ts";
import { joinPod } from "./pod-devices.ts";
import { assertPodVerb, podStateOf } from "./pod-lifecycle.ts";
import { openPod, podComposeCmd, type PodMember } from "./pod-open.ts";
import {
  POD_GUARD_ATTEMPTS,
  podRecordReadNext,
  podRecordReadStart,
} from "./pod-record-read-lifecycle.ts";
import {
  pendingPruneFromRecord,
  settleDns,
  startingFromRecord,
} from "./pod-record.ts";
import { finishLeftoverStart } from "./pod-start.ts";
import {
  parsePodState,
  podGuard,
  podGuardChanged,
  type PodHostState,
  podStateScript,
  replanForHost,
} from "./pod-state.ts";
import { podPublicHostnames } from "./routes.ts";
import { dq } from "./script-text.ts";
import { reachFor } from "./shell.ts";
import { renderPodSyncSummary } from "./summary.ts";

export interface PodSyncResult {
  pod: PodPlan;
  members: { member: PodMember; branch: string }[];
  summary: string;
  concurrencyKey: string;
}

/**
 * `factory-sync` in one or every member, as `repo.user`, with the
 * environment REBUILT from nothing and ONLY that member's `hooks.env`
 * names put back (the single container's rule, per member), then the
 * member's key source re-fetched through the entrypoint's own function.
 * One flock for the whole pass; the pod must be up.
 */
export function podSyncScript(c: {
  paths: PodPaths;
  project: string;
  members: {
    service: string;
    container: string;
    repoUser: string;
    branch: string;
    hooksEnv: readonly string[];
  }[];
  /** The digest of the record the plan was made from (see `provisionPodScript`). */
  expect?: { digest: string } | undefined;
}): string {
  const parts = [lockPreamble(c.paths, "sync")];
  if (c.expect) parts.push(podGuard(c.paths.record, c.expect.digest));
  parts.push(`if ! ${podComposeCmd(c.paths, c.project)} ps --quiet 2>/dev/null | grep -q .; then
  echo "::error::no running pod for project ${dq(c.project)} — run provision first" >&2
  exit 3
fi
SKIPPED=0
`);
  // A member that is not running (a restart loop, a failing hook, not yet in
  // the pod) is SKIPPED with a warning, never a reason to leave the others
  // unsynced; the pass fails only when no member ran. `.State.Running` is
  // false for a restarting container.
  for (const m of c.members) {
    const passthrough = passthroughWords(m.hooksEnv);
    // FACTORY_POD_FILE names the LIVE record (the :ro bind mount, rewritten
    // in place): the workspace pass reads the current set, not a boot copy.
    const inner = `exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/home/${word(m.repoUser)} USER=${word(m.repoUser)} LOGNAME=${word(m.repoUser)} FACTORY_MANIFEST=/opt/factory/manifest.json FACTORY_POD_FILE=/opt/factory/pod.json ${passthrough} factory-sync ${shellQuote(m.branch)}`;
    parts.push(`if [ "$(docker container inspect -f '{{.State.Running}}' ${shellQuote(m.container)} 2>/dev/null)" != true ]; then
  echo "::warning::sync: ${dq(m.service)} (${dq(m.container)}) is not running — skipped" >&2
  SKIPPED=$((SKIPPED+1))
else
  echo "sync: ${dq(m.service)} ← origin/${dq(m.branch)}"
  docker exec -u ${shellQuote(m.repoUser)} ${shellQuote(m.container)} sh -c ${shellQuote(inner)}
  docker exec ${shellQuote(m.container)} bash -c 'FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; write_ssh_keysource; prefetch_authorized_keys'
fi
`);
  }
  parts.push(`if [ "$SKIPPED" -eq ${c.members.length} ]; then
  echo "::error::sync: no member of ${dq(c.project)} is running — run provision first" >&2
  exit 3
fi
`);
  return parts.join("");
}

export async function syncPod(
  input: PodInput,
  deps: ContainerDeps,
  opts: { branch?: string | undefined } = {},
): Promise<PodSyncResult> {
  assertNotOffboarding(input, "sync");
  const ctx = await openPod(input, deps, { verb: "sync" });
  const { paths, target } = ctx;
  const { spec } = input;
  let pod = ctx.pod;
  let members: { member: PodMember; branch: string }[] = [];
  let held: PodHostState = parsePodState("");
  // Read where it is applied: the plan comes from the host's record
  // (its ssh ledger, its started on-demand members), and the script checks
  // under the pod's flock that the record is still that one.
  let loop = podRecordReadStart();
  for (;;) {
    held = parsePodState(
      await deps.ssh.run(
        target,
        podStateScript(
          paths,
          ctx.planned.kept.map((m) => m.plan.service),
          { wakeFor: { project: ctx.pod.project, verb: "sync" } },
        ),
      ),
    );
    assertPodVerb(podStateOf(held), "sync", ctx.pod.project);
    // A start a run left in the record is finished first, then the record is read again.
    loop = podRecordReadNext(loop, "read", {
      leftoverPending: startingFromRecord(held.record) !== undefined,
    });
    if (loop.state === "finishing-leftover") {
      await finishLeftoverStart(ctx, held.record, deps, "sync");
      loop = podRecordReadNext(loop, "leftover_finished");
      continue;
    }
    const replanned = replanForHost(ctx, held.record, deps);
    pod = replanned.pod;
    const chosen = input.entry
      ? replanned.members.filter((m) => m.plan.slug === input.entry)
      : replanned.members;
    if (chosen.length === 0)
      throw new Error(
        `container sync --entry ${input.entry}: not a container member of the pod (members: ${replanned.members.map((m) => m.plan.slug).join(", ")})`,
      );
    members = chosen.map((member) => ({
      member,
      branch:
        opts.branch ??
        member.manifest.sync.branch ??
        member.manifest.repo.defaultBranch,
    }));
    deps.log(
      `sync: ${pod.project} ← ${members.map((m) => `${m.member.plan.service}@${m.branch}`).join(", ")}`,
    );
    const out = await deps.ssh.run(
      target,
      podSyncScript({
        paths,
        project: pod.project,
        expect: { digest: held.digest },
        members: members.map((m) => ({
          service: m.member.plan.service,
          container: m.member.plan.container,
          repoUser: m.member.manifest.repo.user,
          branch: m.branch,
          hooksEnv: m.member.manifest.hooks.env,
        })),
      }),
      { log: deps.log },
    );
    const read = loop.attempt;
    loop = podRecordReadNext(loop, podGuardChanged(out) ? "moved" : "applied");
    if (loop.state === "done") break;
    if (loop.state === "exhausted")
      throw new Error(
        `pod ${pod.project}: its record on the host kept changing while it was synced (${read} reads) — another verb is writing it; nothing was synced, run it again`,
      );
    deps.log(
      `pod ${pod.project}: the record moved between the read and the lock — reading it again (${read}/${POD_GUARD_ATTEMPTS})`,
    );
  }
  await joinPod({ ctx, pod, record: held.record, deps });
  const owed = pendingPruneFromRecord(held.record);
  await publishContainerDns({
    spec,
    pod: {
      project: pod.project,
      zone: pod.zone,
      hostnames: podPublicHostnames(pod),
    },
    prune: owed,
    tunnelId: ctx.tunnelId,
    serverIp: ctx.serverIp,
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  if (owed.length)
    await settleDns(
      deps,
      target,
      paths,
      held.record,
      [],
      podPublicHostnames(pod),
    );
  return {
    pod,
    members,
    summary: renderPodSyncSummary({
      reach: reachFor(input),
      pod,
      members: members.map((m) => ({
        plan: m.member.plan,
        manifest: m.member.manifest,
        branch: m.branch,
      })),
    }),
    concurrencyKey: ctx.key,
  };
}
