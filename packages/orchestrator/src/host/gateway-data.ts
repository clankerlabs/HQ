import type { HostSpec } from "../schema/host.js";
import { withHostShell, type HostEngineDeps } from "./engine.js";
import { GATEWAY_DATA_VOLUME } from "../schema/gateway-config.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import {
  gatewayCopy,
  walkGatewayCopy,
  type GatewayCopyEnd,
} from "./gateway-copy.machine.js";
import {
  ARCHIVE_MAX_BYTES,
  archiveQuiet,
  base64Lines,
  isGzip,
  readMarks,
  receivedArchive,
  SEND_ARCHIVE_SH,
  sizeOf,
  SUM256_SH,
  sumLine,
  unpacks,
  UNPACKED_MAX_BYTES,
} from "./archive-wire.js";

/**
 * `hq gateway backup` and `hq gateway restore`: the gateway's data (`/data` in its container, the
 * volume `gateway_gateway-data`: every workspace, every board and every sign-in) copied off a
 * host and put back on the same host or another one. Both go through the host's runner, so they work
 * on a host that is this machine and on a server alike.
 *
 * The work on the data is the gateway's own (`gateway-server inventory|backup|restore`,
 * apps/gateway/lib/backup.mjs), run in the gateway's own image against the volume, with the gateway
 * container stopped: the files are live SQLite databases. The container is started again whatever
 * happens, when it was running before. The archive crosses the runner in the engine's one archive
 * format (host/archive-wire.ts: base64 between marker lines, its SHA-256 and length beside it, never
 * logged, refused when damaged); a restore checks the same on the host before it stops the gateway.
 *
 * Both need a gateway image that has these commands: one older than them is refused before the
 * gateway is stopped, with the converge that rolls out a current one.
 */

/** What a gateway's data holds (`gateway-server inventory`). */
export interface GatewayInventory {
  workspaces: number;
  boards: number;
  /** The people who have signed in. */
  signIns: number;
  /**
   * The people's connected services, each sealed under the gateway's GATEWAY_CONNECT_KEY, and the
   * workspaces' incoming hooks, whose URLs are signed under its GATEWAY_BROKER_SECRET: both work
   * only on a gateway that holds the same keys.
   */
  connections: number;
  hooks: number;
  holdsData: boolean;
  /** The size of the data directory, in bytes, before compression. */
  bytes: number;
}

/** The most data one backup or restore carries (the archive format's limit). */
export const GATEWAY_DATA_MAX_BYTES = ARCHIVE_MAX_BYTES;

const MARK = {
  /** What the script observed, one event of `gateway-copy.machine.ts` a line; the machine decides the outcome. */
  event: "@@HQ-EVENT@@",
  inventory: "@@HQ-INVENTORY@@",
  restored: "@@HQ-RESTORED@@",
  health: "@@HQ-HEALTH@@",
} as const;

/** What the machine's events are called in the scripts: one place, checked against the machine. */
const EVENT = Object.fromEntries(gatewayCopy.events.map((e) => [e, e])) as {
  readonly [E in (typeof gatewayCopy.events)[number]]: E;
};

/** The machine's end state of a run, from the output of its script. */
function endOf(op: "backup" | "restore", output: string): GatewayCopyEnd {
  const events = output
    .split("\n")
    .filter((l) => l.startsWith(`${MARK.event} `))
    .map((l) => l.slice(MARK.event.length + 1).trim());
  return walkGatewayCopy(op, events);
}

/**
 * The lines every script starts with: the container, its image, whether it runs, and `gw`, the
 * gateway's own command on the volume. The container is started again on the way out, whatever
 * happens, when it was running before, and the script says so last (\`settled\`). An image whose
 * \`gateway-server\` has no \`inventory\` (one built before these commands) is reported before anything is
 * stopped.
 */
const PRELUDE = `set -euo pipefail
event() { echo "${MARK.event} $1"; }
work=
running=false
cleanup() {
  if [ -n "$work" ]; then rm -rf "$work"; fi
  if [ "$running" = true ] && [ "$(docker inspect -f '{{.State.Running}}' gateway)" != true ]; then docker start gateway >/dev/null; fi
  event ${EVENT.settled}
}
trap cleanup EXIT
if ! docker inspect gateway >/dev/null 2>&1; then event ${EVENT.missing}; exit 0; fi
image=$(docker inspect -f '{{.Config.Image}}' gateway)
running=$(docker inspect -f '{{.State.Running}}' gateway)
# The gateway's own command, in its own image, on its volume, with no network (apps/gateway/lib/backup.mjs).
# It reads standard input (a restore's archive): every other call gives it /dev/null, or it would read
# the rest of this script, which bash is reading from the same input.
gw() { mode="$1"; shift; docker run --rm -i --network none -e NODE_NO_WARNINGS=1 --entrypoint gateway-server -v "${GATEWAY_DATA_VOLUME}:/data$mode" "$image" "$@" --quiet; }
work=$(mktemp -d)
usage=$(gw "" help </dev/null 2>&1 || true)
case "$usage" in *"gateway-server inventory"*) ;; *) event ${EVENT.old_image}; exit 0 ;; esac
event ${EVENT.image_ok}
${SUM256_SH}${SEND_ARCHIVE_SH}`;

/**
 * Stops the gateway and counts its data. Its data are live SQLite databases, whose newest rows sit in
 * a write-ahead file while it runs; the count opens the volume read-write because such a file, left
 * behind, needs its index file beside it.
 */
const STOP_AND_COUNT = `if [ "$running" = true ]; then docker stop gateway >/dev/null; fi
inventory=$(gw "" inventory </dev/null)
echo "${MARK.inventory} $inventory"
event ${EVENT.counted}
bytes=$(printf '%s' "$inventory" | sed -n 's/.*"bytes":\\([0-9]*\\).*/\\1/p')
if [ "\${bytes:-0}" -gt ${GATEWAY_DATA_MAX_BYTES} ]; then event ${EVENT.over_limit}; exit 0; fi
`;

/**
 * The backup: stop, pack the volume into a file, start. Its SHA-256 and length are printed on a
 * marker line, then the archive as base64 between the two marker lines.
 */
export const GATEWAY_BACKUP_SCRIPT = `# hq gateway backup: the gateway is stopped while its data is read, and started again
${PRELUDE}${STOP_AND_COUNT}if ! gw :ro backup </dev/null >"$work/archive" 2>"$work/err"; then cat "$work/err" >&2; exit 1; fi
send_archive "$work/archive"
event ${EVENT.copy_done}
`;

/** How long a restored gateway gets to report healthy (its own health check starts after 20 s). */
const HEALTH_WAIT_S = 90;

/**
 * The restore of `archive`: stop and count; refused, and the gateway started again unchanged, when
 * the volume holds data and `replace` is not set; else the gateway's own restore, start, and wait
 * for its health check.
 */
export function gatewayRestoreScript(
  archive: Buffer,
  opts: { replace: boolean },
): string {
  const b64 = base64Lines(archive);
  return `# hq gateway restore: the gateway is stopped while its data is replaced, and started again
${PRELUDE}base64 -d > "$work/archive" <<'HQ_GATEWAY_ARCHIVE'
${b64}
HQ_GATEWAY_ARCHIVE
if [ "$(sum256 "$work/archive")" != "${sumLine(archive)}" ]; then event ${EVENT.bad_sum}; exit 0; fi
${STOP_AND_COUNT}case "$inventory" in *'"holdsData":true'*) ${opts.replace ? ":" : `event ${EVENT.declined}; exit 0`} ;; esac
set +e
gw "" restore${opts.replace ? " --replace" : ""} < "$work/archive" > "$work/out" 2>"$work/err"
code=$?
set -e
if [ "$code" -eq 3 ]; then event ${EVENT.declined}; exit 0; fi
if [ "$code" -ne 0 ]; then cat "$work/err" >&2; exit "$code"; fi
echo "${MARK.restored} $(cat "$work/out")"
event ${EVENT.copy_done}
if [ "$running" = true ]; then
  docker start gateway >/dev/null
  health=starting
  for _ in $(seq 1 ${HEALTH_WAIT_S}); do
    health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' gateway)
    [ "$health" = starting ] || break
    sleep 1
  done
  echo "${MARK.health} $health"
else
  echo "${MARK.health} stopped"
fi
`;
}

/** Refuses a host whose spec runs no gateway of its own, or whose gateway is one node of several. */
export function assertHostRunsGateway(spec: HostSpec, verb: string): void {
  if (!spec.gateway)
    throw new Error(
      `${verb}: host ${spec.id} has no \`gateway:\` block, so it runs no gateway`,
    );
  if (spec.gateway.remote)
    throw new Error(
      `${verb}: host ${spec.id}'s gateway is another host's (\`gateway.remote\`): run it against the host that runs the gateway`,
    );
  if (spec.gateway.cluster)
    throw new Error(
      `${verb}: host ${spec.id}'s gateway is a node of a cluster (\`gateway.cluster\`), whose data is spread over every node; copying one node is not built`,
    );
}

function parseInventory(text: string | undefined): GatewayInventory {
  if (!text) throw new Error("the gateway did not report what its data holds");
  return JSON.parse(text) as GatewayInventory;
}

/** `3 workspaces, 1 board, 2 people signed in` */
export function describeInventory(inv: GatewayInventory): string {
  const n = (count: number, one: string) =>
    `${count} ${one}${count === 1 ? "" : "s"}`;
  return [
    n(inv.workspaces, "workspace"),
    n(inv.boards, "board"),
    `${inv.signIns} ${inv.signIns === 1 ? "person" : "people"} signed in`,
  ].join(", ");
}

/**
 * Refuses a host whose gateway image predates `gateway-server inventory|backup|restore`. A converge
 * rolls out the image the engine names, which has them.
 */
function tooOld(spec: HostSpec, verb: string): Error {
  return new Error(
    `${verb}: host ${spec.id}'s gateway image has no backup command (it predates \`gateway-server backup\`): run \`hq host converge --host ${spec.id}\` first to roll out a current gateway; nothing was stopped or changed`,
  );
}

/**
 * The state a run ended in, or the refusal when it did not end well: a script that never printed
 * its last event left a gateway that may still be stopped.
 */
function endedWell(
  end: GatewayCopyEnd,
  spec: HostSpec,
  verb: string,
): GatewayCopyEnd["state"] {
  if (!end.settled)
    throw new Error(
      `${verb}: host ${spec.id}'s script stopped at "${end.state}" without saying the gateway was left as it was found: look at the gateway on the host (\`docker ps -a\`) and start it if it is stopped`,
    );
  return end.state;
}

/**
 * What of `inv` works only on a gateway with the same keys as the one it was read from, as a
 * sentence; undefined when it holds none of it.
 */
export function keyBoundNote(inv: GatewayInventory): string | undefined {
  const parts: string[] = [];
  if (inv.connections)
    parts.push(
      `${inv.connections} connected service${inv.connections === 1 ? "" : "s"} (sealed under GATEWAY_CONNECT_KEY)`,
    );
  if (inv.hooks)
    parts.push(
      `${inv.hooks} hook URL${inv.hooks === 1 ? "" : "s"} (signed under GATEWAY_BROKER_SECRET)`,
    );
  if (!parts.length) return undefined;
  return `The data holds ${parts.join(" and ")}. They work only on a gateway that holds the same keys as the one backed up; on a host with keys of its own, people connect their services again and make their hooks again.`;
}

function noGateway(spec: HostSpec, verb: string): Error {
  return new Error(
    `${verb}: host ${spec.id} has no gateway container: bring the host up first (\`hq host up --host ${spec.id}\`)`,
  );
}

function tooBig(spec: HostSpec, verb: string, inv: GatewayInventory): Error {
  return new Error(
    `${verb}: host ${spec.id}'s gateway data is ${sizeOf(inv.bytes)}, more than the ${sizeOf(GATEWAY_DATA_MAX_BYTES)} one copy carries; copy the volume \`${GATEWAY_DATA_VOLUME}\` on the host instead`,
  );
}

export { isGzip };

/** Reads the gateway's data off the host behind `target`. */
export async function backupGatewayData(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
): Promise<{ archive: Buffer; inventory: GatewayInventory }> {
  const verb = "gateway backup";
  const output = await deps.ssh.run(target, GATEWAY_BACKUP_SCRIPT, {
    log: archiveQuiet(deps.log),
  });
  const out = readMarks(output);
  const end = endedWell(endOf("backup", output), spec, verb);
  if (end === "absent") throw noGateway(spec, verb);
  if (end === "too_old") throw tooOld(spec, verb);
  const inventory = parseInventory(out.value(MARK.inventory));
  if (end === "too_big") throw tooBig(spec, verb, inventory);
  if (end !== "copied")
    throw new Error(`${verb}: host ${spec.id}'s script ended at "${end}"`);
  const archive = receivedArchive(
    out,
    (expected, arrived) =>
      `${verb}: the archive from host ${spec.id} did not arrive intact (the host sent ${expected}, this end read ${arrived}); nothing was written. Run it again`,
  );
  if (!archive) throw new Error(`${verb}: host ${spec.id} sent no archive`);
  return { archive, inventory };
}

/** Why a restore changed nothing: the host's gateway already holds data and `--replace` was not given. */
export class GatewayRestoreRefused extends Error {}

/** Puts `archive` in place of the gateway's data on the host behind `target`. */
export async function restoreGatewayData(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
  archive: Buffer,
  opts: { replace: boolean },
): Promise<{
  before: GatewayInventory;
  after: GatewayInventory;
  health: string;
}> {
  const verb = "gateway restore";
  if (!isGzip(archive))
    throw new Error(
      `${verb}: the file is not a gzip archive (\`hq gateway backup\` writes one)`,
    );
  if (archive.length > GATEWAY_DATA_MAX_BYTES)
    throw new Error(
      `${verb}: the archive is ${sizeOf(archive.length)}, more than the ${sizeOf(GATEWAY_DATA_MAX_BYTES)} one copy carries`,
    );
  if (!unpacks(archive))
    throw new Error(
      `${verb}: the file is not a whole gzip archive (it is cut short or damaged, or unpacks to more than ${sizeOf(UNPACKED_MAX_BYTES)})`,
    );
  const output = await deps.ssh.run(
    target,
    gatewayRestoreScript(archive, opts),
    { log: archiveQuiet(deps.log) },
  );
  const out = readMarks(output);
  const end = endedWell(endOf("restore", output), spec, verb);
  if (end === "absent") throw noGateway(spec, verb);
  if (end === "too_old") throw tooOld(spec, verb);
  if (end === "damaged")
    throw new Error(
      `${verb}: the archive did not reach host ${spec.id} intact (its SHA-256 differs there); nothing was stopped or changed. Run it again`,
    );
  const before = parseInventory(out.value(MARK.inventory));
  if (end === "too_big") throw tooBig(spec, verb, before);
  if (end === "refused")
    throw new GatewayRestoreRefused(
      `${verb}: host ${spec.id}'s gateway already holds data (${describeInventory(before)}), and a restore replaces all of it: nothing was changed. Back it up first, then pass --replace`,
    );
  if (end !== "copied")
    throw new Error(`${verb}: host ${spec.id}'s script ended at "${end}"`);
  const after = parseInventory(out.value(MARK.restored));
  return { before, after, health: out.value(MARK.health) ?? "unknown" };
}

/** `hq gateway backup --host <id>`: the gateway's data, read off the host. */
export async function gatewayBackup(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<{ archive: Buffer; inventory: GatewayInventory }> {
  assertHostRunsGateway(spec, "gateway backup");
  return withHostShell(spec, deps, "gateway backup", (target) =>
    backupGatewayData(spec, deps, target),
  );
}

/**
 * `hq gateway restore --host <id>`: `archive` in place of the gateway's data. With `replace`, the
 * data that is about to be replaced is read off first and handed to `opts.keep` BEFORE anything is
 * changed, so the caller holds a copy even when the restore then fails; `keep` is not called when
 * the gateway held nothing.
 */
export async function gatewayRestore(
  spec: HostSpec,
  deps: HostEngineDeps,
  archive: Buffer,
  opts: {
    replace: boolean;
    keep?: (current: Buffer, inventory: GatewayInventory) => void;
  },
): Promise<{
  before: GatewayInventory;
  after: GatewayInventory;
  health: string;
}> {
  assertHostRunsGateway(spec, "gateway restore");
  return withHostShell(spec, deps, "gateway restore", async (target) => {
    if (opts.replace) {
      const current = await backupGatewayData(spec, deps, target);
      if (current.inventory.holdsData)
        opts.keep?.(current.archive, current.inventory);
    }
    return restoreGatewayData(spec, deps, target, archive, {
      replace: opts.replace,
    });
  });
}
