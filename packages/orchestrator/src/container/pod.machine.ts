import { defineMachine, step } from "../machine/machine.js";

/**
 * The pod's lifecycle as ONE machine. What the host
 * OBSERVES is the pod record (`container.json`) and nothing else:
 *
 *   no record                         → `absent`
 *   a v2 record                       → `running`
 *   a v2 record marked `tearing-down` → `tearing-down` (a teardown or purge started and
 *                                        its DNS names or tailnet device are not all gone)
 *   a v1 record, or a record-less v1 layout (`manifest.json`) → `needs-migration`
 *
 * The other states exist inside one run: `provisioning` (the script holds the flock),
 * `stale` (an unattended run left a running container as it was), `purged` (a purge
 * removed every volume; the host cannot tell it from `absent`, one run can).
 *
 * The verbs are events. The table says which verb is legal in which state; a refused pair is
 * an explicit result the caller turns into one clear message BEFORE anything is changed.
 * Completion events (`provisioned`, `removed`, …) move a state a verb entered.
 * @public
 */
export const POD_STATES = [
  "absent",
  "provisioning",
  "running",
  "stale",
  "tearing-down",
  "purged",
  "needs-migration",
] as const;
export type PodState = (typeof POD_STATES)[number];

/** The verbs a developer or the cron runs against a pod. */
const POD_VERBS = [
  "provision",
  "sync",
  "select",
  "teardown",
  "purge",
  "fleet_sync",
] as const;
export type PodVerb = (typeof POD_VERBS)[number];

export interface PodMachineContext {
  /** `provision_failed`: whether a pod record was already on the host (the pod stays what it was). */
  hadRecord?: boolean;
}

const hadRecord = (c: PodMachineContext) => c.hadRecord === true;

export const podMachine = defineMachine<
  PodState,
  | PodVerb
  | "provisioned"
  | "provisioned_stale"
  | "provision_failed"
  | "removed"
  | "removed_with_volumes",
  PodMachineContext
>({
  name: "pod",
  initial: "absent",
  events: [
    ...POD_VERBS,
    "provisioned",
    "provisioned_stale",
    "provision_failed",
    "removed",
    "removed_with_volumes",
  ],
  states: {
    absent: {
      on: {
        provision: { to: "provisioning", effects: ["write-record"] },
        // Idempotent: the teardown script says "no pod found" and succeeds.
        teardown: { to: "absent" },
        purge: { to: "absent" },
      },
    },
    provisioning: {
      on: {
        provisioned: { to: "running" },
        provisioned_stale: { to: "stale" },
        provision_failed: [
          { to: "running", guard: hadRecord },
          { to: "absent" },
        ],
      },
    },
    running: {
      on: {
        provision: { to: "provisioning", effects: ["write-record"] },
        sync: { to: "running" },
        select: { to: "running" },
        fleet_sync: { to: "provisioning", effects: ["write-record"] },
        teardown: { to: "tearing-down", effects: ["mark-tearing-down"] },
        purge: { to: "tearing-down", effects: ["mark-tearing-down"] },
      },
    },
    stale: {
      on: {
        provision: { to: "provisioning", effects: ["write-record"] },
        sync: { to: "stale" },
        select: { to: "stale" },
        fleet_sync: { to: "provisioning", effects: ["write-record"] },
        teardown: { to: "tearing-down", effects: ["mark-tearing-down"] },
        purge: { to: "tearing-down", effects: ["mark-tearing-down"] },
      },
    },
    "tearing-down": {
      on: {
        // Resume: the same removal, again, until nothing is left (every step is idempotent).
        teardown: { to: "tearing-down", effects: ["finish-removal"] },
        purge: { to: "tearing-down", effects: ["finish-removal"] },
        fleet_sync: { to: "tearing-down", effects: ["finish-removal"] },
        removed: { to: "absent", effects: ["delete-record"] },
        removed_with_volumes: { to: "purged", effects: ["delete-record"] },
      },
    },
    purged: {
      on: {
        provision: { to: "provisioning", effects: ["write-record"] },
        teardown: { to: "purged" },
        purge: { to: "purged" },
      },
    },
    "needs-migration": {
      on: {
        // Never touched by the cron; its developer removes it by hand (teardown handles the old layout).
        fleet_sync: { to: "needs-migration" },
        teardown: { to: "absent" },
        purge: { to: "purged" },
      },
    },
  },
});

/** What the host record says (see the header). `record` is the parsed container.json, if any. */
export function podStateOf(host: {
  record: { v?: number; phase?: string } | undefined;
  /** A record-less v1 layout (`<dir>/manifest.json` and no `container.json`). */
  legacyLayout?: boolean | undefined;
}): PodState {
  const r = host.record;
  if (!r) return host.legacyLayout ? "needs-migration" : "absent";
  if (r.v !== 2) return "needs-migration";
  return r.phase === "tearing-down" ? "tearing-down" : "running";
}

/** A verb the pod's state does not allow: nothing was changed. */
export class PodVerbRefused extends Error {
  constructor(
    readonly state: PodState,
    readonly verb: PodVerb,
    message: string,
  ) {
    super(message);
    this.name = "PodVerbRefused";
  }
}

/**
 * The machine's verdict on `verb` in `state`, as a message or nothing.
 * `project` names the pod in the message.
 */
export function refusalFor(
  state: PodState,
  verb: PodVerb,
  project: string,
): string | undefined {
  const r = step(podMachine, state, verb, {});
  if (r.ok) return undefined;
  switch (state) {
    case "absent":
    case "purged":
      return `${verb}: ${project} holds no pod record — run provision first`;
    case "tearing-down":
      return `${verb}: ${project} is half torn down (a removal did not finish: its DNS names or its tailnet device are still held) — run teardown again to finish it, then provision`;
    case "needs-migration":
      return `${verb}: ${project} on this host is a v1 single container, not a pod — remove it manually before a pod can be provisioned there`;
    default:
      return `${verb}: ${project} is ${state}; ${verb} is not allowed now`;
  }
}

/** Throws `PodVerbRefused` when the table refuses; returns otherwise. */
export function assertPodVerb(
  state: PodState,
  verb: PodVerb,
  project: string,
): void {
  const msg = refusalFor(state, verb, project);
  if (msg) throw new PodVerbRefused(state, verb, msg);
}
