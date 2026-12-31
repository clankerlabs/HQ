import { shellQuote } from "../host/converge.ts";
import { planPod, type PodPlan } from "../plan/plan.ts";
import type { ContainerEngineId } from "../schema/host.ts";
import type { ContainerDeps } from "./deps.ts";
import { diskFreeProbe } from "./disk.ts";
import { EGRESS_MANAGEMENT_KEY_ENV, EGRESS_SLOTS } from "./egress.ts";
import { S3_ROOT_SECRET_KEY_ENV } from "./env.ts";
import type { PodPaths } from "./layout.ts";
import { mintedReadLines, parseMinted, unquoteEnv } from "./minted.ts";
import { type PodContext, type PodMember, podMembersFor } from "./pod-open.ts";
import {
  type AnyContainerRecord,
  isPodRecord,
  ledgerFromRecord,
  startedFromRecord,
} from "./pod-record.ts";
import { wakeLine } from "./sleep.ts";

/**
 * Plans the pod AGAIN with what only the host knows — its record's ssh-port
 * ledger and its started on-demand members — over the same authorised
 * candidates `openPod` planned from. A host with no pod record keeps the
 * plan it has (the positional default, which becomes the first ledger).
 */
export function replanForHost(
  ctx: PodContext,
  record: AnyContainerRecord | undefined,
  deps: Pick<ContainerDeps, "env">,
): { pod: PodPlan; members: PodMember[] } {
  if (!record || !isPodRecord(record))
    return { pod: ctx.pod, members: ctx.members };
  const { input } = ctx;
  const pod = planPod(ctx.planned.read, input.user, input.spec, {
    entry: input.entry,
    zone: input.zone,
    started: startedFromRecord(record),
    sshLedger: ledgerFromRecord(record),
  });
  return {
    pod,
    members: podMembersFor(
      pod,
      ctx.planned.kept,
      ctx.paths,
      input.user,
      deps.env,
    ),
  };
}

export interface PodHostState {
  /** The record under the pod's name — v2 (a pod), v1 (a single container; provision refuses), or none. */
  record: AnyContainerRecord | undefined;
  /** `SRH_TOKEN` of each member's on-host `redis.env`, by service — reused so an unchanged member keeps its token. */
  redisTokens: Record<string, string>;
  /**
   * `ROOT_SECRET_ACCESS_KEY` of each member's on-host `s3.env`, by service —
   * the same reuse. A member provisioned before the store changed has a file written
   * under the retired store's names and matches nothing here, so its secret is
   * minted afresh: correct, because that provision also replaces the store
   * binary and the env file that exports the secret to the app.
   */
  s3Secrets: Record<string, string>;
  /** The `env.minted` values each member's on-host env file carries, by service then name — kept, never made again. */
  minted: Record<string, Record<string, string>>;
  /** The egress proxy's management key from `_egress/management.env` — minted once, then reused. */
  egressManagementKey?: string | undefined;
  /** The pod's slot in the host's ledger of proxy networks (`egressSlotScript`), when the read asked for one: a number, `full` (every slot is held) or `locked`. */
  egressSlot?: number | "full" | "locked" | undefined;
  /** How many OTHER pods hold a record on the host (`pod-count=`): what the host's admission counts. */
  podCount?: number | undefined;
  /** Free GiB on the disk that holds the pods' volumes (`disk-free-gib=`): the host's `pods.minFreeGib` is measured against it. */
  diskFreeGib?: number | undefined;
  /** The pod sleeps (`pod-asleep=`, sleep.ts): everything of it but `net` is stopped until somebody comes back. */
  asleep?: true | undefined;
  /**
   * What the host's shell made of the record when it was read (`absent` when there is none): the
   * fields a plan is made from — presence, version, phase, the ssh ledger, the started members,
   * the published names, the device, each member's names. The script that applies the plan
   * compares it again under the flock (`pod-guard`). Selection fields are not part of it: the
   * script re-reads the selection under the flock anyway.
   */
  digest: string;
}

/**
 * The shell function that digests a pod record — ONE text for the read-back and for the guard, so
 * the two can never disagree. `absent` for no file; `unreadable` when the file does not parse.
 */
export const POD_DIGEST_FN = `pod_digest() {
  if [ -f "$1" ]; then
    jq -S -c '.pod as $p | {v: .v, phase: .phase, ledger: $p.sshLedger, started: $p.started, starting: $p.starting, dns: $p.dns, device: $p.tailscaleDeviceId, names: [.repos[]? | select(.kind == "container") | .hostnames]}' "$1" 2>/dev/null | sha256sum | cut -c1-16 || echo unreadable
  else
    echo absent
  fi
}`;

/**
 * The guard a script runs RIGHT AFTER taking the pod's flock: the record must still be the one the
 * engine planned from. If it is not, nothing is touched and the engine reads again.
 */
export function podGuard(recordFile: string, digest: string): string {
  return `${POD_DIGEST_FN}
if [ "$(pod_digest ${shellQuote(recordFile)})" != ${shellQuote(digest)} ]; then
  echo "pod-guard=changed"
  exit 0
fi
`;
}

/** The host said the record moved: `pod-guard=changed` was the script's whole answer. */
export function podGuardChanged(output: string): boolean {
  return /^pod-guard=changed$/m.test(output);
}

/**
 * The pod a cron was converging is gone: a teardown or a purge removed it between the discovery
 * and the lock. The cron never rebuilds it.
 */
export class PodGoneError extends Error {
  readonly project: string;

  constructor(project: string) {
    super(
      `pod ${project} is gone: a teardown or purge removed it while this run was queued — it is not rebuilt`,
    );
    this.project = project;

    this.name = "PodGoneError";
  }
}

/**
 * An unattended provision met a pod that is asleep (`sync.sleep`): nobody is there to need the new
 * files, so it is left asleep. Thrown after the owner's access was checked, so a person who left is still found.
 */
export class PodAsleepError extends Error {
  readonly project: string;

  constructor(project: string) {
    super(
      `pod ${project} is asleep: nothing was changed; the next sync after it wakes converges it, or its developer's own \`provision\` does`,
    );
    this.project = project;

    this.name = "PodAsleepError";
  }
}

/**
 * Read back, BEFORE rendering, what a provision must not mint anew: the
 * record (whose `selected` the host-side choice honours and whose member
 * hostnames give the DNS prune set) and each member's REST token and
 * object-store secret. Outside
 * the flock — a stale answer costs one needless recreate, never
 * correctness (the script re-reads the record under the lock).
 */
export function podStateScript(
  paths: PodPaths,
  services: readonly string[],
  opts: {
    egressSlotFor?: string | undefined;
    engine?: ContainerEngineId | undefined;
    /** The `env.minted` names of each member, by service: their kept values are read from the member's env file. */
    minted?: Readonly<Record<string, readonly string[]>> | undefined;
    /** The verb needs the pod running: a sleeping one wakes before it is read. */
    wakeFor?: { project: string; verb: "sync" | "select" } | undefined;
  } = {},
): string {
  const lines = [
    `set -u`,
    ...(opts.wakeFor
      ? [wakeLine(paths, opts.wakeFor.project, opts.wakeFor.verb).trimEnd()]
      : []),
    `if [ -f ${shellQuote(paths.sleep.asleep)} ]; then echo "pod-asleep=1"; fi`,
    POD_DIGEST_FN,
    `if [ -f ${shellQuote(paths.record)} ]; then echo "pod-record-begin"; cat ${shellQuote(paths.record)}; echo; echo "pod-record-end"; fi`,
    `echo "pod-record-digest=$(pod_digest ${shellQuote(paths.record)})"`,
    `if [ -f ${shellQuote(paths.egress.managementEnv)} ]; then printf 'pod-egress-key=%s\\n' "$(sed -n 's/^${EGRESS_MANAGEMENT_KEY_ENV}=//p' ${shellQuote(paths.egress.managementEnv)} | head -1)"; fi`,
  ];
  for (const svc of services) {
    const f = shellQuote(paths.member(svc).redisEnv);
    lines.push(
      `if [ -f ${f} ]; then printf 'pod-redis-token=%s:%s\\n' ${shellQuote(svc)} "$(sed -n 's/^SRH_TOKEN=//p' ${f} | head -1)"; fi`,
    );
    const g = shellQuote(paths.member(svc).s3Env);
    lines.push(
      `if [ -f ${g} ]; then printf 'pod-s3-secret=%s:%s\\n' ${shellQuote(svc)} "$(sed -n 's/^${S3_ROOT_SECRET_KEY_ENV}=//p' ${g} | head -1)"; fi`,
    );
  }
  lines.push(
    ...mintedReadLines(
      Object.entries(opts.minted ?? {}).map(([service, names]) => ({
        service,
        envFile: paths.member(service).envFile,
        names,
      })),
    ),
  );
  if (opts.egressSlotFor)
    lines.push(egressSlotScript(paths, opts.egressSlotFor));
  // The other pods on the host (a record each; a single container counts as one):
  // what `pods.max` and `pods.memoryOvercommit` are measured against.
  const containers = paths.dir.replace(/\/[^/]+$/, "");
  lines.push(
    `n=0; for f in ${shellQuote(containers)}/*/container.json; do [ -f "$f" ] || continue; [ "$f" = ${shellQuote(paths.record)} ] && continue; n=$((n+1)); done; echo "pod-count=$n"`,
    diskFreeProbe(opts.engine),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * The pod's slot in the host's ledger of proxy networks (egress.ts
 * `egressSubnetForSlot`): `<hostDir>/egress-slots/<n>` holds the project that
 * has slot `n`. Under ONE host-wide lock, a project keeps the slot it has,
 * else takes the lowest free one; two first provisions at the same moment
 * therefore never get the same network. A teardown keeps the slot (the pod's
 * volumes are kept too); a purge gives it back (`egressSlotReleaseScript`).
 * Prints `pod-egress-slot=<n>`, or `full` when every slot is held, or `locked`
 * when the lock could not be taken in a minute.
 */
export function egressSlotScript(paths: PodPaths, project: string): string {
  const q = shellQuote;
  return `mkdir -p ${q(paths.egressSlots)}
(
  if ! flock -w 60 8; then echo "pod-egress-slot=locked"; exit 0; fi
  SLOT=""
  for f in ${q(paths.egressSlots)}/[0-9]*; do
    [ -f "$f" ] || continue
    case "$f" in *.tmp) continue ;; esac
    if [ "$(cat "$f" 2>/dev/null)" = ${q(project)} ]; then SLOT="\${f##*/}"; break; fi
  done
  if [ -z "$SLOT" ]; then
    n=0
    while [ "$n" -lt ${EGRESS_SLOTS} ]; do
      if [ ! -e ${q(paths.egressSlots)}/"$n" ]; then
        printf '%s\n' ${q(project)} > ${q(paths.egressSlots)}/"$n".tmp && mv -f ${q(paths.egressSlots)}/"$n".tmp ${q(paths.egressSlots)}/"$n" && SLOT="$n"
        break
      fi
      n=$((n + 1))
    done
  fi
  echo "pod-egress-slot=\${SLOT:-full}"
) 8>${q(`${paths.egressSlots}/.lock`)}`;
}

/** A purge gives the pod's slot back, under the same lock. */
export function egressSlotReleaseScript(
  paths: PodPaths,
  project: string,
): string {
  const q = shellQuote;
  return `if [ -d ${q(paths.egressSlots)} ]; then
(
  flock -w 60 8 || exit 0
  for f in ${q(paths.egressSlots)}/[0-9]*; do
    [ -f "$f" ] || continue
    if [ "$(cat "$f" 2>/dev/null)" = ${q(project)} ]; then rm -f "$f"; echo "pod-egress-slot-released=\${f##*/}"; fi
  done
) 8>${q(`${paths.egressSlots}/.lock`)}
fi
`;
}

export function parsePodState(output: string): PodHostState {
  const state: PodHostState = {
    record: undefined,
    redisTokens: {},
    s3Secrets: {},
    minted: parseMinted(output),
    digest: /^pod-record-digest=(\S+)$/m.exec(output)?.[1] ?? "absent",
  };
  const rec = /^pod-record-begin\n([\s\S]*?)\npod-record-end$/m.exec(output);
  if (rec) {
    try {
      const j = JSON.parse(rec[1]!) as AnyContainerRecord;
      if (j && typeof j === "object" && (j.v === 1 || j.v === 2))
        state.record = j;
    } catch {
      state.record = undefined;
    }
  }
  for (const m of output.matchAll(/^pod-redis-token=([^:\n]+):(.*)$/gm)) {
    const value = unquoteEnv(m[2]!);
    if (value) state.redisTokens[m[1]!] = value;
  }
  for (const m of output.matchAll(/^pod-s3-secret=([^:\n]+):(.*)$/gm)) {
    const value = unquoteEnv(m[2]!);
    if (value) state.s3Secrets[m[1]!] = value;
  }
  const key = unquoteEnv(/^pod-egress-key=(.*)$/m.exec(output)?.[1] ?? "");
  if (/^[A-Za-z0-9_-]{16,}$/.test(key)) state.egressManagementKey = key;
  const count = /^pod-count=(\d+)$/m.exec(output)?.[1];
  if (count !== undefined) state.podCount = Number(count);
  const free = /^disk-free-gib=(\d+)$/m.exec(output)?.[1];
  if (free !== undefined) state.diskFreeGib = Number(free);
  if (/^pod-asleep=1$/m.test(output)) state.asleep = true;
  const slot = /^pod-egress-slot=(\d+|full|locked)$/m.exec(output)?.[1];
  if (slot === "full" || slot === "locked") state.egressSlot = slot;
  else if (slot !== undefined) state.egressSlot = Number(slot);
  return state;
}

/**
 * What the provision script prints last: the selection it stamped.
 */
export function parsePodProvisionOutput(output: string): {
  selected: string | undefined;
  /** UNATTENDED only: what the script left running but would have restarted (`pod-stale=svc:reason[,reason]…`). */
  stale: PodStale[];
} {
  return {
    selected: /^pod-selected=(\S+)$/m.exec(output)?.[1],
    stale: (/^pod-stale=(.*)$/m.exec(output)?.[1] ?? "")
      .split(/\s+/)
      .filter((w) => w.includes(":"))
      .map((w) => {
        const i = w.indexOf(":");
        return {
          service: w.slice(0, i),
          reasons: w
            .slice(i + 1)
            .split(",")
            .filter(
              (r): r is PodStaleReason =>
                r === "files" || r === "image" || r === "compose",
            ),
        };
      })
      .filter((x) => x.reasons.length > 0),
  };
}

/** Why an unattended run left a container as it was: its files changed on the host, or the pull moved its image. */
type PodStaleReason = "files" | "image" | "compose";

/** A container (a member's service, or `net`) an unattended run reported `pod-stale=` — the developer's `provision` applies it. */
export interface PodStale {
  service: string;
  reasons: PodStaleReason[];
}
