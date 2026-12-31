import type { PodPlan } from "../plan/plan.ts";
import type { ContainerDeps } from "./deps.ts";
import { assertNotOffboarding, type PodInput } from "./container-input.ts";
import { assertPodVerb, podStateOf } from "./pod-lifecycle.ts";
import {
  podMemberStartEffects,
  podMemberStartStateOf,
  type PodStartingIntent,
} from "./pod-member-start-lifecycle.ts";
import { openPod, type PodMember } from "./pod-open.ts";
import { provisionPod } from "./pod-provision.ts";
import { isPodRecord } from "./pod-record.ts";
import {
  finishLeftoverStart,
  finishStart,
  parseSelectOutput,
  selectScript,
} from "./pod-start.ts";
import { parsePodState, podStateScript, replanForHost } from "./pod-state.ts";
import { reachFor } from "./shell.ts";
import { renderSelection } from "./summary.ts";
import { type SelectVerifyResult, verifySelect } from "./verify.ts";
import { VerifyError } from "./verify-result.ts";

export interface PodSelectResult {
  pod: PodPlan;
  member: PodMember;
  verify: SelectVerifyResult;
  summary: string;
  concurrencyKey: string;
}

export async function selectPod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodSelectResult> {
  assertNotOffboarding(input, "select");
  if (!input.entry)
    throw new Error(
      "container select needs --entry <owner/name>: the member to make the pod's public repo",
    );
  const ctx = await openPod(input, deps, { verb: "select" });
  const { paths, target } = ctx;
  const { spec } = input;
  // The host's record: select needs a pod, and its ssh ledger and
  // started members decide the ports the front door is verified against. The
  // applier in `net` takes the pod's flock itself, so this read cannot be
  // guarded by the host's lock; the applier refuses a member the record does
  // not hold, and the verify below reads what the host really did.
  const readHeld = async () =>
    parsePodState(
      await deps.ssh.run(
        target,
        podStateScript(
          paths,
          ctx.planned.kept.map((m) => m.plan.service),
          { wakeFor: { project: ctx.pod.project, verb: "select" } },
        ),
      ),
    );
  let held = await readHeld();
  assertPodVerb(podStateOf(held), "select", ctx.pod.project);
  // A start a run that did not finish left behind is finished first.
  if (await finishLeftoverStart(ctx, held.record, deps, "select")) {
    held = await readHeld();
    assertPodVerb(podStateOf(held), "select", ctx.pod.project);
  }
  const replanned = replanForHost(ctx, held.record, deps);
  const member = replanned.members.find((m) => m.plan.slug === input.entry);
  if (!member)
    throw new Error(
      `container select: --entry ${input.entry} is not a container member of the pod`,
    );
  /** The pod with `selected` behind its name, checked from outside. */
  const verified = async (
    pod: PodPlan,
    selected: PodSelectResult["member"],
  ): Promise<PodSelectResult> => {
    const member = { plan: selected.plan, manifest: selected.manifest };
    const verify = await verifySelect({
      spec,
      pod,
      member,
      paths: { routes: paths.routes },
      target,
      deps: {
        ssh: deps.ssh,
        fetch: deps.fetch,
        sleep: deps.sleep,
        log: deps.log,
      },
    });
    return {
      pod,
      member: selected,
      verify,
      summary: renderSelection({ reach: reachFor(input), pod, member, verify }),
      concurrencyKey: ctx.key,
    };
  };
  // An `on-demand` member the host is not running yet is STARTED first, and
  // only it: an unattended provision (never recreates a running container)
  // adds its service, records it as started and moves the name in the same
  // write, with the start's intent (pod-member-start-lifecycle.ts); the member is
  // then verified and the intent promoted, or the whole start reverted.
  const startState = podMemberStartStateOf(
    held.record && isPodRecord(held.record) ? held.record.pod : undefined,
    member.plan.slug,
  );
  if (
    member.plan.start === "on-demand" &&
    podMemberStartEffects(startState, "start").includes("write-starting")
  ) {
    deps.log(
      `select: ${member.plan.slug} is on-demand and not running — starting it (no other container is recreated)`,
    );
    const intent: PodStartingIntent = {
      slug: member.plan.slug,
      // The selection the pod had before this run: where it goes back to if
      // the member does not come up.
      ...(held.record && isPodRecord(held.record)
        ? { previous: held.record.selected }
        : {}),
      at: deps.now().toISOString(),
    };
    let result: PodSelectResult;
    try {
      const started = await provisionPod(input, deps, {
        unattended: true,
        start: intent,
      });
      const now = started.members.find((m) => m.plan.slug === member.plan.slug);
      if (!now)
        throw new Error(
          `select ${member.plan.slug}: the pod did not start it — ${started.pod.members.length} member(s) run`,
        );
      const startedPod: PodPlan = { ...started.pod, selected: now.plan.slug };
      result = await verified(startedPod, now);
    } catch (error) {
      // A member that did not come up must not stay recorded as started
      // with the public name pointing at it: back to the last good one.
      await finishStart({ ctx, slug: member.plan.slug, event: "failed", deps });
      throw error;
    }
    await finishStart({ ctx, slug: member.plan.slug, event: "verified", deps });
    return result;
  }
  const pod: PodPlan = { ...replanned.pod, selected: member.plan.slug };
  deps.log(
    `select: ${pod.project} → ${member.plan.slug} (${member.plan.service}, ssh :${member.plan.sshPort})`,
  );
  const out = await deps.ssh.run(
    target,
    selectScript(pod.net, member.plan.slug),
    { log: deps.log },
  );
  const { rc, message } = parseSelectOutput(out);
  switch (rc) {
    case 0:
      break;
    case 1:
      throw new VerifyError(
        `select ${member.plan.slug}: the applier reported a failure — ${message || "(no detail)"}`,
      );
    case 2:
      throw new Error(
        `select ${member.plan.slug} refused by ${pod.net}: ${message || "(no detail)"}`,
      );
    case 3:
      throw new Error(
        `select ${member.plan.slug}: ${pod.net} holds no pod record — run provision first (${message || "no detail"})`,
      );
    case 4:
      throw new Error(
        `select ${member.plan.slug}: ${pod.net} is not running — run provision first (${message || "no detail"})`,
      );
    default:
      throw new Error(
        `select ${member.plan.slug}: factory-pod-select in ${pod.net} exited ${rc ?? "without a code"} — ${message || "(no detail)"}`,
      );
  }
  return verified(pod, member);
}
