import { shellQuote } from "../host/converge.ts";
import type { PodPlan } from "../plan/plan.ts";
import type { SshLedger } from "../schema/fleet.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { ContainerDeps } from "./deps.ts";
import { lockPreamble } from "./host-scripts.ts";
import type { PodPaths } from "./layout.ts";
import type { PodStartingIntent } from "./pod-member-start-lifecycle.ts";
import type { PodMember } from "./pod-open.ts";

/**
 * `container.json` beside the generated files: WHO holds the container and
 * WHICH repo it is, so `fleet sync` can converge every container on a host
 * from the fleet and so a second repo cannot take over a developer's one
 * name (one domain per developer — `dev-{user}` for every
 * repo; the first repo provisioned under it owns it until torn down).
 */
export interface ContainerRecord {
  v: 1;
  project: string;
  user: string;
  repo: { url: string; slug: string; name: string };
  /** `fleet`: provisioned from a fleet entry (re-converged by `fleet sync`); `manifest`: a dev-container file on the runner. */
  source: "fleet" | "manifest";
  fleet?: { ref: string; sha: string; devcontainerPath: string } | undefined;
}

export interface PodRecordMember {
  kind: "container";
  slug: string;
  url: string;
  name: string;
  service: string;
  container: string;
  sshPort: number;
  ports: number[];
  hostnames: string[];
  health: string;
  netns: "shared" | "isolated";
  preserveVolumes: boolean;
  /** `/workspace/<name>` — where every member sees this checkout when it is a sibling. */
  path: string;
  /** Mounted in every member (`pod.siblings` and this entry's `pod.sibling`). */
  sibling: boolean;
  fleet: { ref: string; sha: string; devcontainerPath: string };
}

interface PodRecordWorkspace {
  kind: "workspace";
  slug: string;
  url: string;
  name: string;
  path: string;
  fleet: { ref: string; sha: string };
}

/**
 * `container.json` v2 — bind-mounted `:ro` as `/opt/factory/pod.json` in
 * `net` and every member (the image's `factory-select`, `factory-start`
 * and `main_net` read it). Top-level `repo` = the SELECTED member. No secret
 * ever enters it. `selected`/`selectedAt`/`repo`/`pod.frontDoor.target`
 * are STAMPED on the host inside the flock (`provisionPodScript`) and
 * rewritten in place by `factory-pod-select`; the values rendered here are
 * the plan's answer for the inputs given.
 */
export interface PodRecord {
  v: 2;
  kind: "pod";
  project: string;
  user: string;
  source: "fleet";
  repo: { url: string; slug: string; name: string };
  pod: {
    net: string;
    hostname: string;
    tailscaleHostname: string;
    frontDoor: { port: 22; target: number };
    /** The ssh-port ledger (stable ports): each container entry's port and every released one. */
    sshLedger: SshLedger;
    /** The `pod.start: on-demand` members running in this pod (by slug) — kept so a later provision or sync does not stop them. Absent when none. */
    started?: string[];
    /** An on-demand member a select started and has not verified yet (pod-member-start-lifecycle.ts): written with `started`, dropped when it is promoted or reverted. Absent otherwise. */
    starting?: PodStartingIntent;
    /** The tailnet device `net` registered, by id: what a removal or a keep names. Written after a verified join; absent until one. */
    tailscaleDeviceId?: string;
    /**
     * The public names this pod owns in DNS: `published` is what the last run wrote
     * successfully; `pendingPrune` is the set a run decided to remove BEFORE it called DNS, so a
     * crash or a refused call is finished by the next run. Absent until a run owed one.
     */
    dns?: { published: string[]; pendingPrune?: string[] };
  };
  /** Set while a teardown or purge is removing the pod and not everything is gone yet (DNS names, the tailnet device); the record is deleted last. */
  phase?: "tearing-down";
  /** Set by `fleet sync` when every entry definitively denies the owner: when it first saw so. Absent while the owner is allowed; a provision writes a record without it. */
  membership?: { state: "unauthorised"; since: string };
  /** The pod's coordination space and checkout (named for the fleet's coordination repository, `pod.default` else the first enabled; every repo of the pod is tracked in it); absent only for a fleet with nothing enabled. `GATEWAY_WORKSPACE` comes from here. */
  coordination?: { slug: string; space: string; path: string };
  /** The HQ when it is one of the pod's entries: the checkout a session opens in first (`path` is `/workspace/<name>`). Absent otherwise: the first session then opens at the shared root. */
  hq?: { slug: string; path: string };
  selected: string;
  selectedAt: string;
  repos: (PodRecordMember | PodRecordWorkspace)[];
}

export type AnyContainerRecord = ContainerRecord | PodRecord;

export function isPodRecord(r: AnyContainerRecord): r is PodRecord {
  return r.v === 2;
}

export function podRecord(c: {
  pod: PodPlan;
  members: readonly Pick<PodMember, "plan" | "fleet">[];
  /** ISO time of this choice; the host keeps the previous one when the selection is unchanged. */
  selectedAt: string;
  /** What the previous record learned that a plan cannot know: the device id and the DNS names. Carried so a provision never forgets it. */
  carry?:
    | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
    | undefined;
}): PodRecord {
  const { pod } = c;
  const selected =
    pod.members.find((m) => m.slug === pod.selected) ?? pod.members[0]!;
  return {
    v: 2,
    kind: "pod",
    project: pod.project,
    user: pod.user,
    source: "fleet",
    repo: { url: selected.url, slug: selected.slug, name: selected.name },
    pod: {
      net: pod.net,
      hostname: pod.apex,
      tailscaleHostname: pod.tailscaleHostname,
      frontDoor: { port: 22, target: selected.sshPort },
      sshLedger: pod.sshLedger,
      ...(pod.started?.length ? { started: pod.started } : {}),
      ...(c.carry?.tailscaleDeviceId
        ? { tailscaleDeviceId: c.carry.tailscaleDeviceId }
        : {}),
      ...(c.carry?.dns ? { dns: c.carry.dns } : {}),
      ...(c.carry?.starting ? { starting: c.carry.starting } : {}),
    },
    ...(pod.coordination ? { coordination: pod.coordination } : {}),
    ...(pod.hq ? { hq: pod.hq } : {}),
    selected: selected.slug,
    selectedAt: c.selectedAt,
    repos: [
      ...c.members.map(
        (m): PodRecordMember => ({
          kind: "container",
          slug: m.plan.slug,
          url: m.plan.url,
          name: m.plan.name,
          service: m.plan.service,
          container: m.plan.container,
          sshPort: m.plan.sshPort,
          ports: m.plan.ports,
          hostnames: m.plan.hostnames,
          health: m.plan.health,
          netns: m.plan.netns,
          preserveVolumes: m.plan.preserveVolumes,
          path: m.plan.path,
          sibling: pod.siblings && m.plan.sibling,
          fleet: m.fleet
            ? {
                ref: m.fleet.ref,
                sha: m.fleet.sha,
                devcontainerPath: m.fleet.devcontainerPath,
              }
            : m.plan.fleet,
        }),
      ),
      ...pod.workspaces.map(
        (w): PodRecordWorkspace => ({
          kind: "workspace",
          slug: w.slug,
          url: w.url,
          name: w.name,
          path: w.path,
          fleet: w.fleet,
        }),
      ),
    ],
  };
}

/**
 * The ssh-port ledger a pod's record holds. `undefined` for a pod with no
 * record: its first ledger is the positional default.
 */
export function ledgerFromRecord(
  record: AnyContainerRecord | undefined,
): SshLedger | undefined {
  return record && isPodRecord(record) ? record.pod?.sshLedger : undefined;
}

/** The `pod.start: on-demand` members the record says are running. */
export function startedFromRecord(
  record: AnyContainerRecord | undefined,
): string[] {
  return record && isPodRecord(record) ? (record.pod?.started ?? []) : [];
}

/** The carry with the pending DNS removals of THIS plan. */
export function carryWithDns(
  previous: AnyContainerRecord | undefined,
  pending: readonly string[],
):
  | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
  | undefined {
  const carried = carriedFromRecord(previous);
  const dns = dnsForRecord(previous, pending);
  const out = {
    ...(carried?.tailscaleDeviceId
      ? { tailscaleDeviceId: carried.tailscaleDeviceId }
      : {}),
    ...(carried?.starting ? { starting: carried.starting } : {}),
    ...(dns ? { dns } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** What a previous record learned that a plan cannot know (see `podRecord`'s `carry`). */
function carriedFromRecord(
  record: AnyContainerRecord | undefined,
):
  | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
  | undefined {
  if (!record || !isPodRecord(record) || !record.pod) return undefined;
  const { tailscaleDeviceId, dns, starting } = record.pod;
  if (!tailscaleDeviceId && !dns && !starting) return undefined;
  return {
    ...(tailscaleDeviceId ? { tailscaleDeviceId } : {}),
    ...(dns ? { dns } : {}),
    ...(starting ? { starting } : {}),
  };
}

/** The start a select recorded and did not finish (`pod.starting`), if any. */
export function startingFromRecord(
  record: AnyContainerRecord | undefined,
): PodStartingIntent | undefined {
  const s = record && isPodRecord(record) ? record.pod?.starting : undefined;
  return s && typeof s.slug === "string" && s.slug ? s : undefined;
}

/** The tailnet device id the pod's record holds. */
export function deviceIdFromRecord(
  record: AnyContainerRecord | undefined,
): string | undefined {
  return record && isPodRecord(record)
    ? record.pod?.tailscaleDeviceId
    : undefined;
}

/**
 * A small, atomic edit of the pod's record under its flock: `patch` is merged into it (objects
 * deep, arrays replaced) and each `unset` jq path is deleted. The record is written IN PLACE (the
 * containers bind-mount it) and only while it exists and is not being torn down.
 */
export function podRecordPatchScript(c: {
  paths: PodPaths;
  patch: object;
  unset?: readonly string[] | undefined;
}): string {
  const q = shellQuote;
  const { paths } = c;
  const del = (c.unset ?? []).map((p) => ` | del(${p})`).join("");
  return `${lockPreamble(paths, "record")}if [ -f ${q(paths.record)} ] && [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null)" != tearing-down ]; then
  jq --argjson patch ${q(JSON.stringify(c.patch))} '. * $patch${del}' ${q(paths.record)} > ${q(`${paths.record}.patch`)} && cat ${q(`${paths.record}.patch`)} > ${q(paths.record)}
  rm -f ${q(`${paths.record}.patch`)}
  echo "pod-record-patched=1"
fi
`;
}

/** The public names a previous record held — what `departedHostnames` compares against. */
export function recordHostnames(
  record: AnyContainerRecord | undefined,
): string[] {
  if (!record || !isPodRecord(record)) return [];
  const out: string[] = [];
  const add = (h: string) => {
    if (!out.includes(h)) out.push(h);
  };
  for (const r of record.repos ?? [])
    if (r.kind === "container") for (const h of r.hostnames ?? []) add(h);
  // What DNS was last given, and what a run decided to remove but may not have.
  for (const h of record.pod?.dns?.published ?? []) add(h);
  for (const h of record.pod?.dns?.pendingPrune ?? []) add(h);
  return out;
}

/** The names a record owes DNS the removal of (write-ahead). */
export function pendingPruneFromRecord(
  record: AnyContainerRecord | undefined,
): string[] {
  return record && isPodRecord(record)
    ? [...(record.pod?.dns?.pendingPrune ?? [])]
    : [];
}

/**
 * The `pod.dns` a provision writes BEFORE it calls DNS: what was published before, and the names
 * this plan drops (`pending`) — so a crash after the host script, or a DNS call that fails, leaves
 * the record owing their removal. Nothing is written when nothing is owed and the record never held any.
 */
function dnsForRecord(
  previous: AnyContainerRecord | undefined,
  pending: readonly string[],
): PodRecord["pod"]["dns"] | undefined {
  const held =
    previous && isPodRecord(previous) ? previous.pod?.dns : undefined;
  if (!pending.length && !held) return undefined;
  return {
    published: held?.published ?? recordHostnames(previous),
    ...(pending.length ? { pendingPrune: [...pending] } : {}),
  };
}

/** After DNS took the union: the record says so, and owes nothing (only when it said otherwise). */
export async function settleDns(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  paths: PodPaths,
  record: AnyContainerRecord | undefined,
  pending: readonly string[],
  union: readonly string[],
): Promise<void> {
  const held = record && isPodRecord(record) ? record.pod?.dns : undefined;
  if (!pending.length && !held) return;
  if (
    !pending.length &&
    !held?.pendingPrune?.length &&
    held?.published?.length === union.length &&
    union.every((n) => held.published.includes(n))
  )
    return;
  await deps.ssh.run(
    target,
    podRecordPatchScript({
      paths,
      patch: { pod: { dns: { published: [...union] } } },
      unset: [".pod.dns.pendingPrune"],
    }),
    { log: deps.log },
  );
}
