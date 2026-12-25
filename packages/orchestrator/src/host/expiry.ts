import { ActionNeededError } from "../action-needed.js";
import { gatewayProjectOf } from "../runtime/compose/names.js";
import { machineTarget } from "../runtime/compose/host-spec.js";
import type { HostSpec } from "../schema/host.js";
import { hostDir } from "./layout.js";
import { shellQuote } from "./shell.js";
import type { SshRunner } from "../transport/ssh.js";
import type { ExpiryStatus } from "./expiry.machine.js";

/**
 * A host that should not outlive its run (its state is `ephemeral`; `host up --ttl 2h` sets the life) carries its own end. Before
 * anything is created the engine writes `expires_at` into the host's folder and starts a timer ON THE
 * HOST, a program of its own (`sh -c` in a session of its own, nothing of it written to a file) that is not a child of the job that started it: when
 * the job is killed, cancelled or loses its runner's connection, the timer is still there, and at
 * the moment it stops the host's containers. The states and moves are `expiry.machine.ts`.
 *
 *   `<host folder>/expiry/`
 *     expires_at   the moment, UTC, `2026-12-18T14:03:00Z`: the one fact the timer reads
 *     state        `armed` or `expired`
 *     watch.lock   held by the timer that is running: one timer per host
 *     log          what the timer did, one line each
 *
 * At the moment the timer, in this order: removes the scratch folders of `pod run` from every running
 * container of the host (`.runs`, beside the clones: nobody is told, the run is over), stops every
 * container of the host (its Traefik, its pods, its gateway), and records `expired`. It stops, never removes:
 * the images, the volumes and the state stay, and `host up` starts the host again. Docker not answering is
 * tried again every few seconds until it does; the timer ends when it has stopped the host, or when
 * `expires_at` is gone (`host down`).
 *
 * Only a host that is this machine and keeps its state in the run's folder (`state.orchestrator.backend:
 * ephemeral`) carries an expiry (`hasExpiry`): its state ends with it, so the folder the timer reads lives as
 * long as the host does. A developer's pod
 * has no end: at most it sleeps while nobody uses it (container/sleep.ts).
 */

/** The default life of an ephemeral host: the longest a CI job runs on a hosted runner is six hours. */
export const DEFAULT_TTL_SECONDS = 4 * 3600;
/** The longest life `--ttl` takes: a host that should last longer is not ephemeral. */
export const MAX_TTL_SECONDS = 7 * 24 * 3600;
/** How often the timer looks at the clock and at `expires_at` when it is waiting. */
const TIMER_POLL_SECONDS = 15;

const UNITS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

/** `2h`: a whole number of seconds, minutes, hours or days (`45s`, `90m`, `2h`, `1d`), at most seven days. */
export function parseDuration(
  text: string,
  flag: string,
  why = "the longest it takes",
): number {
  const m = /^([1-9][0-9]{0,6})([smhd])$/.exec(text.trim());
  if (!m)
    throw new ActionNeededError(
      `${flag} \`${text}\` is not a duration: a whole number and one unit, \`45s\`, \`90m\`, \`2h\` or \`1d\` (at most 7d)`,
    );
  const seconds = Number(m[1]) * UNITS[m[2]!]!;
  if (seconds > MAX_TTL_SECONDS)
    throw new ActionNeededError(`${flag} ${text} is more than 7d: ${why}`);
  return seconds;
}

/** `--ttl 2h`. */
export const parseTtl = (text: string): number =>
  parseDuration(
    text,
    "--ttl",
    `a host that should live that long is not an ephemeral host (a host whose state is not \`ephemeral\` has no end of its own)`,
  );

/** Does this host carry an expiry? One that is this machine and whose state ends with the run (`state.orchestrator.backend: ephemeral`). */
export function hasExpiry(spec: HostSpec): boolean {
  return (
    spec.transport.provider === "local" &&
    spec.state.orchestrator?.backend === "ephemeral"
  );
}

/** The folder of the host's expiry on the machine. */
export function expiryDir(spec: HostSpec): string {
  return `${hostDir(spec)}/expiry`;
}

/**
 * The timer, as a program. Run by `sh -c` from the arming script: no file of it is written. The
 * values are the spec's, quoted here: the timer holds no secret and reads nothing but its folder
 * and the container engine.
 */
export function timerScript(spec: HostSpec): string {
  const dir = expiryDir(spec);
  const gateway = gatewayProjectOf(spec);
  return `#!/bin/sh
# Written by \`hq host up\` (an ephemeral state) for host ${spec.id}: stops its containers when expires_at has passed.
dir=${shellQuote(dir)}
host=${shellQuote(spec.id)}
hostdir=${shellQuote(hostDir(spec))}
gateway=${shellQuote(gateway ?? "")}
log() { printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$dir/log"; }
exec 9>"$dir/watch.lock"
flock -n 9 || exit 0
log "timer started (pid $$)"
while :; do
  [ -f "$dir/expires_at" ] || { log "disarmed: no expires_at"; exit 0; }
  at=$(date -u -d "$(cat "$dir/expires_at")" +%s 2>/dev/null) || { log "expires_at is not a time: $(cat "$dir/expires_at")"; exit 1; }
  now=$(date -u +%s)
  [ "$now" -ge "$at" ] && break
  left=$((at - now))
  [ "$left" -gt ${TIMER_POLL_SECONDS} ] && left=${TIMER_POLL_SECONDS}
  sleep "$left" 9>&-
done
log "expired: stopping host $host"
names() {
  docker ps --filter "label=hq.host=$host" --format '{{.Names}}'
  [ -n "$gateway" ] && docker ps --filter "label=com.docker.compose.project=$gateway" --format '{{.Names}}'
  docker ps --format '{{.Label "com.docker.compose.project.working_dir"}}	{{.Names}}' | awk -F '\\t' -v d="$hostdir/containers/" 'index($1, d) == 1 { print $2 }'
}
until docker info >/dev/null 2>&1; do
  log "the container engine does not answer; trying again"
  sleep ${TIMER_POLL_SECONDS} 9>&-
done
list=$(names | sort -u)
for c in $list; do
  wd=$(docker inspect -f '{{.Config.WorkingDir}}' "$c" 2>/dev/null) || continue
  case "$wd" in /?*) ;; *) continue ;; esac
  runs="$(dirname "$wd")/.runs"
  docker exec -u 0 "$c" rm -rf -- "$runs" >/dev/null 2>&1 && log "removed $runs in $c"
done
if [ -n "$list" ]; then
  until docker stop -t 10 $list >/dev/null 2>&1; do
    log "docker stop failed; trying again"
    sleep ${TIMER_POLL_SECONDS} 9>&-
  done
fi
printf 'expired\\n' > "$dir/state"
log "stopped: $(printf '%s' "$list" | tr '\\n' ' ')"
`;
}

/**
 * Arms the host: the moment is `ttlSeconds` from now on the host's own clock, written first, then the
 * timer started in a session of its own (`setsid`) with nothing of this script's descriptors, so it is
 * not stopped with the job that started it. A GitHub Actions runner also ends, when a job ends, every process
 * whose environment carries the job's `RUNNER_TRACKING_ID` (it finds them in `/proc`, a new session does not
 * hide from it), so the timer starts without that variable (`env -u`) and is not one of them. A timer already waiting reads the new moment; it is the one
 * timer (`watch.lock`), so a second `arm` starts none. Prints `armed <moment>`.
 */
export function armScript(spec: HostSpec, ttlSeconds: number): string {
  const dir = expiryDir(spec);
  const timer = timerScript(spec);
  return `set -eu
for tool in flock setsid; do
  command -v "$tool" >/dev/null 2>&1 || { echo "host expiry needs \\\`$tool\\\` (util-linux) on this machine" >&2; exit 1; }
done
dir=${shellQuote(dir)}
mkdir -p "$dir"
at=$(( $(date -u +%s) + ${ttlSeconds} ))
date -u -d "@$at" +%Y-%m-%dT%H:%M:%SZ > "$dir/expires_at.next"
mv -f "$dir/expires_at.next" "$dir/expires_at"
printf 'armed\\n' > "$dir/state"
env -u RUNNER_TRACKING_ID setsid sh -c ${shellQuote(timer)} </dev/null >>"$dir/log" 2>&1 &
echo "armed $(cat "$dir/expires_at")"
`;
}

/** Ends the expiry of a host that is removed: no moment, no state; the timer sees that and ends. */
function disarmScript(spec: HostSpec): string {
  const dir = expiryDir(spec);
  return `set -eu
dir=${shellQuote(dir)}
rm -f "$dir/expires_at" "$dir/expires_at.next" "$dir/state"
`;
}

/** Reads the host's expiry: `unarmed`, or `<state> <moment>`. */
function statusScript(spec: HostSpec): string {
  const dir = expiryDir(spec);
  return `set -u
dir=${shellQuote(dir)}
if [ -f "$dir/state" ] && [ -f "$dir/expires_at" ]; then
  printf '%s %s\\n' "$(cat "$dir/state")" "$(cat "$dir/expires_at")"
else
  echo unarmed
fi
`;
}

/** What `statusScript` printed. */
export function parseStatus(output: string): ExpiryStatus {
  const line = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  const m = /^(armed|expired) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/.exec(
    line ?? "",
  );
  if (m) return { state: m[1] as "armed" | "expired", expiresAt: m[2]! };
  if (line === "unarmed") return { state: "unarmed" };
  throw new Error(
    `host expiry: the host's answer is not a state: ${JSON.stringify(line ?? "")}`,
  );
}

/** The calls the host engine makes to arm, read and end an expiry: the host's own transport. */
export interface ExpiryDeps {
  ssh: SshRunner;
  log: (line: string) => void;
}

/** Arms the expiry of a host that is this machine, and says when. */
export async function armExpiry(
  spec: HostSpec,
  deps: ExpiryDeps,
  ttlSeconds: number,
): Promise<ExpiryStatus & { state: "armed" }> {
  const out = await deps.ssh.run(
    machineTarget(spec),
    armScript(spec, ttlSeconds),
    { log: deps.log },
  );
  const status = parseStatus(out);
  if (status.state !== "armed")
    throw new Error(`host expiry: arming answered ${status.state}`);
  deps.log(
    `host ${spec.id}: ephemeral, it stops itself at ${status.expiresAt} (a timer on this machine, not the job that started it); host down ends it`,
  );
  return status as ExpiryStatus & { state: "armed" };
}

/** Ends the expiry of a host that is this machine. */
export async function disarmExpiry(
  spec: HostSpec,
  deps: ExpiryDeps,
): Promise<void> {
  await deps.ssh.run(machineTarget(spec), disarmScript(spec), {
    log: deps.log,
  });
}

/** Reads the expiry of a host that is this machine. */
export async function readExpiry(
  spec: HostSpec,
  deps: ExpiryDeps,
): Promise<ExpiryStatus> {
  return parseStatus(
    await deps.ssh.run(machineTarget(spec), statusScript(spec), {
      log: deps.log,
    }),
  );
}
