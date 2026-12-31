import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * Starting a `pod.start: on-demand` member (a `select` of a member the pod does not run yet).
 * The record (`container.json`) is the state, and each move is ONE record write under the pod's
 * flock:
 *
 *   unstarted  the member is not in `pod.started`
 *   starting   `pod.starting` names it: the provision that starts it wrote it into `pod.started`,
 *              moved `selected` onto it and recorded the intent (`pod.starting`) in the same
 *              write, BEFORE compose starts it. Nothing is verified yet.
 *   started    in `pod.started` and no intent: verified
 *   reverted   the start failed: one edit dropped it from `pod.started`, dropped the intent and
 *              put `selected` back (the record then reads `unstarted`; a later select starts it again)
 *
 * The run that starts it promotes or reverts it. A run that dies first leaves `starting` in the
 * record, and the next verb that reads the record finishes it (verify, then promote or revert)
 * before its own work. `reselect` is the applier in `net` for the name the revert put back.
 */
export const podMemberStartLifecycle = defineLifecycle({
  name: "pod_member_start",
  initial: "unstarted",
  events: ["start", "verified", "failed"],
  states: {
    unstarted: {
      on: { start: { to: "starting", effects: ["write-starting"] } },
    },
    starting: {
      on: {
        verified: { to: "started", effects: ["promote"] },
        failed: { to: "reverted", effects: ["revert", "reselect"] },
      },
    },
    started: { terminal: true },
    reverted: { terminal: true },
  },
});

export type PodMemberStartState =
  | "unstarted"
  | "starting"
  | "started"
  | "reverted";

/** The intent a start writes into the record (`pod.starting`). */
export interface PodStartingIntent {
  /** The member being started. */
  slug: string;
  /** The selection before the start: where the name goes back on a revert. */
  previous?: string | undefined;
  /** ISO time of the write that started it. */
  at: string;
}

/** What the record says about `slug`. */
export function podMemberStartStateOf(
  pod:
    | { started?: readonly string[]; starting?: { slug?: string } }
    | undefined,
  slug: string,
): PodMemberStartState {
  if (pod?.starting?.slug === slug) return "starting";
  return pod?.started?.includes(slug) ? "started" : "unstarted";
}

/** The effects the lifecycle asks for (none when the pair is refused). */
export function podMemberStartEffects(
  state: PodMemberStartState,
  event: "start" | "verified" | "failed",
): readonly string[] {
  const r = transition(podMemberStartLifecycle, state, event);
  return r.ok ? r.effects : [];
}

/**
 * How long a start can be in flight: a select's job is cancelled after 90 minutes
 * (`orchestrator-deploy.yml`). An intent older than that has no run behind it.
 */
const POD_START_MAX_MS = 90 * 60 * 1000;

/** Whether the run that wrote `intent` is certainly gone by `now`. A time that does not parse counts as gone. */
export function podStartAbandoned(intent: { at?: string }, now: Date): boolean {
  const at = Date.parse(intent.at ?? "");
  return !Number.isFinite(at) || now.getTime() - at > POD_START_MAX_MS;
}
