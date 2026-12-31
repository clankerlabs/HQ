import type { HostSpec } from "../schema/host.ts";
import { withHostShell } from "./host-shell.ts";
import type { HostEngineDeps } from "./deps.ts";
import {
  GATEWAY_DATA_VOLUME,
  GATEWAY_SECRETS_PATH,
  TOOLS_CONTAINER,
  TOOLS_DATA_VOLUME,
  gatewaySecretFile,
} from "../schema/gateway-config.ts";
import { shellQuote } from "./shell.ts";
import { TOOLS_DOOR_CONTAINER, waitForToolsScript } from "./tools.ts";
import type { SshRunner, SshTarget } from "../transport/ssh.ts";
import {
  gatewayCopyLifecycle,
  walkGatewayCopy,
  type GatewayCopyEnd,
} from "./gateway-copy-lifecycle.ts";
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
} from "./archive-wire.ts";

/**
 * `hq gateway backup` and `hq gateway restore`: the gateway's data (`/data` in its container, the
 * volume `gateway_gateway-data`: every workspace, every board and every sign-in) copied off a
 * host and put back on the same host or another one. Both go through the host's runner, so they work
 * on a host that is this machine and on a server alike.
 *
 * The work on the data is the gateway's own (`gateway-server inventory|backup|restore`,
 * apps/gateway/src/server/backup.ts), run in the gateway's own image against the volume, with the gateway
 * container stopped: the files are live SQLite databases. The container is started again whatever
 * happens, when it was running before. The archive crosses the runner in the engine's one archive
 * format (host/archive-wire.ts: base64 between marker lines, its SHA-256 and length beside it, never
 * logged, refused when damaged); a restore checks the same on the host before it stops the gateway.
 *
 * On a host with a tools server (`gateway.tools`) its data goes along in the same archive, stopped and
 * started with the gateway: the accounts people connected, the connectors and the automations. It opens only
 * on a gateway of the same name that holds the same GATEWAY_TOOLS_SECRET, so a restore anywhere else leaves
 * it out and says so (`toolsNote`).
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
  /** The connectors and automations that have run in the tools server beside it. */
  apps: number;
  holdsData: boolean;
  /** The size of the data directory, in bytes, before compression. */
  bytes: number;
}

/** What a restore did with the tools server's data (ToolsOutcome, apps/gateway/src/server/backup.ts). */
export type ToolsOutcome =
  | "restored"
  | "none"
  | "no-server"
  | "other-key"
  | "other-name";

export interface GatewayBackup {
  archive: Buffer;
  inventory: GatewayInventory;
  /** The tools server's data is in it. */
  tools: boolean;
}

/** What a gateway holds after a restore. */
export interface GatewayRestored {
  before: GatewayInventory;
  after: GatewayInventory;
  health: string;
  tools: ToolsOutcome;
  /** The tools server did not come back in time; absent when it did, or when the host runs none. */
  toolsNotReady?: boolean;
}

/** The most data one backup or restore carries (the archive format's limit). */
export const GATEWAY_DATA_MAX_BYTES = ARCHIVE_MAX_BYTES;

const MARK = {
  /** What the script observed, one event of `gateway-copy-lifecycle.ts` a line; the lifecycle decides the outcome. */
  event: "@@HQ-EVENT@@",
  inventory: "@@HQ-INVENTORY@@",
  restored: "@@HQ-RESTORED@@",
  health: "@@HQ-HEALTH@@",
  noTools: "@@HQ-NO-TOOLS-SERVER@@",
  toolsNotReady: "@@HQ-TOOLS-NOT-READY@@",
} as const;

/** What the lifecycle's events are called in the scripts: one place, checked against its table. */
const EVENT = Object.fromEntries(
  gatewayCopyLifecycle.events.map((e) => [e, e]),
) as {
  readonly [E in (typeof gatewayCopyLifecycle.events)[number]]: E;
};

/** The end state of a run, from the output of its script. */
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
const prelude = (spec: HostSpec): string => `set -euo pipefail
event() { echo "${MARK.event} $1"; }
work=
running=false
tools=
cleanup() {
  if [ -n "$work" ]; then rm -rf "$work"; fi
  if [ "$running" = true ] && [ "$(docker inspect -f '{{.State.Running}}' gateway)" != true ]; then docker start gateway >/dev/null; fi
  if [ -n "$tools" ] && [ "$(docker inspect -f '{{.State.Running}}' "$tools")" != true ]; then docker start "$tools" >/dev/null; fi
  event ${EVENT.settled}
}
trap cleanup EXIT
if ! docker inspect gateway >/dev/null 2>&1; then event ${EVENT.missing}; exit 0; fi
image=$(docker inspect -f '{{.Config.Image}}' gateway)
running=$(docker inspect -f '{{.State.Running}}' gateway)
# The gateway's own command, in its own image, on its volume, with no network (apps/gateway/src/server/backup.ts).
# It reads standard input (a restore's archive): every other call gives it /dev/null, or it would read
# the rest of this script, which bash is reading from the same input.
tools_secret=
gw() {
  mode="$1"; shift
  set -- --entrypoint gateway-server -v "${GATEWAY_DATA_VOLUME}:/data$mode" "$image" "$@" --quiet
${withTools(spec)}  docker run --rm -i --network none -e NODE_NO_WARNINGS=1 "$@"
}
${findTools(spec)}work=$(mktemp -d)
usage=$(gw "" help </dev/null 2>&1 || true)
case "$usage" in *"gateway-server inventory"*) ;; *) event ${EVENT.old_image}; exit 0 ;; esac
event ${EVENT.image_ok}
${SUM256_SH}${SEND_ARCHIVE_SH}`;

const TOOLS_SECRET_FILE = `${GATEWAY_SECRETS_PATH}/${gatewaySecretFile("GATEWAY_TOOLS_SECRET")}`;

/** Whether the tools server is up: `tools_secret` is the file its door has, `tools` the container to start again. */
function findTools(spec: HostSpec): string {
  if (!spec.gateway?.tools) return "";
  return `tools_secret=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${TOOLS_SECRET_FILE}"}}{{.Source}}{{end}}{{end}}' ${TOOLS_DOOR_CONTAINER} 2>/dev/null || true)
if [ -z "$tools_secret" ]; then echo "${MARK.noTools}"
elif [ "$(docker inspect -f '{{.State.Running}}' ${TOOLS_CONTAINER} 2>/dev/null)" = true ]; then tools=${TOOLS_CONTAINER}; fi
`;
}

/**
 * On a host whose tools server is up, `gw` has that server's data beside the gateway's. The two belong to two
 * users, so it runs as root with only what reads, replaces and gives back their files.
 */
function withTools(spec: HostSpec): string {
  const gateway = spec.gateway;
  if (!gateway?.tools) return "";
  return `  if [ -n "$tools_secret" ]; then
    set -- --user 0:0 --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID \\
      -e TOOLS_GATEWAY=${shellQuote(gateway.host)} -e GATEWAY_TOOLS_SECRET_FILE=${TOOLS_SECRET_FILE} \\
      -v "${TOOLS_DATA_VOLUME}:/tools-data$mode" -v "$tools_secret:${TOOLS_SECRET_FILE}:ro" "$@" --tools /tools-data
  fi
`;
}

/**
 * Stops the gateway and counts its data. Its data are live SQLite databases, whose newest rows sit in
 * a write-ahead file while it runs; the count opens the volume read-write because such a file, left
 * behind, needs its index file beside it.
 */
const STOP_AND_COUNT = `if [ "$running" = true ]; then docker stop gateway >/dev/null; fi
if [ -n "$tools" ]; then docker stop -t 60 "$tools" >/dev/null; fi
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
export const gatewayBackupScript = (
  spec: HostSpec,
): string => `# hq gateway backup: the gateway is stopped while its data is read, and started again
${prelude(spec)}${STOP_AND_COUNT}if ! gw :ro backup </dev/null >"$work/archive" 2>"$work/err"; then cat "$work/err" >&2; exit 1; fi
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
  spec: HostSpec,
  archive: Buffer,
  opts: { replace: boolean },
): string {
  const b64 = base64Lines(archive);
  return `# hq gateway restore: the gateway is stopped while its data is replaced, and started again
${prelude(spec)}base64 -d > "$work/archive" <<'HQ_GATEWAY_ARCHIVE'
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
  if [ -n "$tools" ]; then
    docker start "$tools" >/dev/null
    ${waitForToolsScript("tools_ready").trim().split("\n").join("\n    ")}
    if [ "$tools_ready" != yes ] || ! docker exec gateway gateway-server tools-setup >/dev/null </dev/null; then echo "${MARK.toolsNotReady}"; fi
  fi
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

/** What became of the connected accounts and automations in an archive, as a sentence; undefined when it held none. */
export function toolsNote(
  spec: HostSpec,
  outcome: ToolsOutcome,
): string | undefined {
  const left =
    "The archive also holds connected accounts, connectors and automations, which were left out:";
  switch (outcome) {
    case "none":
      return undefined;
    case "restored":
      return "The connected accounts, connectors and automations are the archive's too.";
    case "no-server":
      return `${left} host ${spec.id} runs no tools server. Give its spec \`gateway.tools\`, run \`hq host up --host ${spec.id}\`, and restore again with --replace.`;
    case "other-key":
      return `${left} they are sealed with another host's GATEWAY_TOOLS_SECRET, so host ${spec.id} cannot open them. Restore on a host that holds the same secret, or connect the accounts again.`;
    case "other-name":
      return `${left} they belong to the people of a gateway of another name than ${spec.gateway?.host}. Restore on a host whose \`gateway.host\` is the same, or connect the accounts again.`;
  }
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

/** Reads the gateway's data off the host behind `target`. */
export async function backupGatewayData(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
): Promise<GatewayBackup> {
  const verb = "gateway backup";
  const output = await deps.ssh.run(target, gatewayBackupScript(spec), {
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
  return {
    archive,
    inventory,
    tools: spec.gateway?.tools !== undefined && !out.has(MARK.noTools),
  };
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
): Promise<GatewayRestored> {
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
    gatewayRestoreScript(spec, archive, opts),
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
  const { tools, ...after } = parseInventory(
    out.value(MARK.restored),
  ) as GatewayInventory & { tools: ToolsOutcome };
  return {
    before,
    after,
    health: out.value(MARK.health) ?? "unknown",
    tools,
    ...(out.has(MARK.toolsNotReady) ? { toolsNotReady: true } : {}),
  };
}

/** `hq gateway backup --host <id>`: the gateway's data, read off the host. */
export async function gatewayBackup(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<GatewayBackup> {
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
): Promise<GatewayRestored> {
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

/** The two verbs' calls to the host, which a test answers itself. */
export interface GatewayDataIo {
  backup: typeof gatewayBackup;
  restore: typeof gatewayRestore;
}
