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
} from "../host/archive-wire.js";
import { shellQuote } from "../host/shell.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import { TOOLS_CONTAINER } from "../schema/gateway-config.js";
import { registryLogin, type Registry } from "./checkpoint.js";

/**
 * VOLUMES, COPIED BETWEEN HOSTS: the pod's named volumes (`repo-data`, `postgres-data`, `docker-data`,
 * `workspace-data`, the redis and s3 stores) read off one host and put in place on another, for
 * `hq host move` (host/move.ts). Every script runs through the host's runner (`this machine` or ssh)
 * and the archive crosses it in the engine's one archive format (host/archive-wire.ts): one gzip tar of
 * one volume, its SHA-256 and length beside it, at most 256 MiB packed, never logged.
 *
 * A volume is read by a container started on the host (`docker run --user 0 --entrypoint tar`), as a
 * checkpoint does, so ownership is the container's own numbers (`--numeric-owner`) and a host that remaps
 * user ids reads and writes the same ones. The image the container runs is one a pod container of the
 * source runs. The move puts that image on the target BEFORE anything is stopped (`readerImageScript`:
 * the provision's own registry login, then the pull, then a check that the image has the tools the
 * scripts use: GNU tar, find and coreutils); the import itself never pulls.
 *
 * Both ends compute the volume's DIGEST: every path with its type, mode, owner and link target, and
 * the SHA-256 of every file's bytes (never an mtime, a directory's size or a socket, which no copy
 * carries). A volume whose digest on the target differs from the one the source read is refused.
 *
 * What is left on the source: nothing is changed or removed. What is written on the target is a volume
 * under the compose project's own name and labels (so the provision that follows takes it as its
 * own) and the label `hq.move=<id>`: a retry of the same move recreates a volume it made, and never
 * writes over a volume it did not, nor under a container that exists.
 */

/** The keys of the volumes a move leaves behind: a device identity and the keys a provision writes. */
const IDENTITY_KEYS = /(^|-)(tailscale-state|ssh-keys)$/;

/** The inner Docker's images: a cache the pod pulls again, and by far the biggest volume. */
const DOCKER_DATA_KEY = /(^|-)docker-data$/;

/** The volume keys that hold a clone: the boot after a move keeps their branch and commit, once. */
const CLONE_KEY = /(^|-)repo-data$/;

/** What a move does with a volume key: copy it, leave it (an identity), or leave it by the person's choice. */
export type VolumeFate = "copy" | "identity" | "cache";

export function volumeFate(
  key: string,
  withoutDockerData: boolean,
): VolumeFate {
  if (IDENTITY_KEYS.test(key)) return "identity";
  if (withoutDockerData && DOCKER_DATA_KEY.test(key)) return "cache";
  return "copy";
}

export const isDockerData = (key: string): boolean => DOCKER_DATA_KEY.test(key);

/** The label a move puts on what it makes. */
const MOVE_LABEL = "hq.move";

/** `@@HQ-…@@` lines of the scripts below. */
const MARK = {
  container: "@@HQ-CONTAINER@@",
  volume: "@@HQ-VOLUME@@",
  gateway: "@@HQ-GATEWAY@@",
  stopped: "@@HQ-STOPPED@@",
  started: "@@HQ-STARTED@@",
  notStarted: "@@HQ-NOT-STARTED@@",
  noVolume: "@@HQ-NO-VOLUME@@",
  digest: "@@HQ-DIGEST@@",
  tooBig: "@@HQ-TOO-BIG@@",
  damaged: "@@HQ-DAMAGED@@",
  exists: "@@HQ-EXISTS@@",
  noImage: "@@HQ-NO-IMAGE@@",
  noTools: "@@HQ-NO-TOOLS@@",
  hasImage: "@@HQ-HAS-IMAGE@@",
  ready: "@@HQ-READY@@",
  imported: "@@HQ-IMPORTED@@",
  image: "@@HQ-IMAGE@@",
} as const;

/** The compose labels a project's containers and volumes carry. */
const PROJECT_LABEL = "com.docker.compose.project";
const VOLUME_LABEL = "com.docker.compose.volume";

interface ObservedContainer {
  name: string;
  running: boolean;
  image: string;
}

interface ObservedVolume {
  /** The Docker name: `<project>_<key>`. */
  name: string;
  /** The compose volume key (`repo-data`, `web-postgres-data`). */
  key: string;
  /** What it holds, before compression. */
  bytes: number;
}

export interface ObservedPod {
  project: string;
  /** The reader image lacks a tool the copy needs (GNU tar, find, sha256sum, sort). */
  lacksTools?: boolean | undefined;
  /** The image that reads and writes the pod's volumes: the one of its clone's container (a Debian image), else its first container. */
  image?: string | undefined;
  containers: ObservedContainer[];
  volumes: ObservedVolume[];
}

export interface Observed {
  pods: ObservedPod[];
  /** The gateway container and its data volume, when the host runs one. */
  gateway?:
    | {
        running: boolean;
        image: string;
        bytes: number;
        /** Whether the tools server beside it runs; undefined when the host has none. */
        tools?: boolean | undefined;
      }
    | undefined;
}

/**
 * What the copy runs inside the reader image: GNU tar (`--numeric-owner`), GNU find (`-printf`),
 * sha256sum, sort and cut. A busybox image has some of them and not the others.
 */
const TOOLS_IN_CONTAINER =
  "tar --version 2>&1 | grep -q GNU && find /dev/null -printf '' && sha256sum /dev/null >/dev/null && sort </dev/null && cut -d' ' -f1 </dev/null";

/**
 * Read-only: for each compose project, its containers (running or not, with their images) and its
 * volumes with their sizes; and the gateway container and its data. The sizes are read by a container
 * of the project's own image, with no network, the volume mounted read-only.
 */
export function observeScript(c: {
  projects: readonly string[];
  gatewayVolume?: string | undefined;
}): string {
  const q = shellQuote;
  return `# hq host move: what the host holds of these pods (read only)
set -euo pipefail
size() { # image volume -> bytes
  docker run --rm --network none --user 0 -v "$2:/v:ro" --entrypoint du "$1" -sb /v | cut -f1
}
for p in ${c.projects.map(q).join(" ")}; do
  image=""
  cloned=no
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    line=$(docker inspect -f '{{.State.Running}} {{.Config.Image}}' "$c")
    echo "${MARK.container} $p $c $line"
    [ -n "$image" ] || image="\${line#* }"
    # The container that holds the clone runs the pod's own (Debian) image, which has GNU tar, find and du.
    if [ "$cloned" = no ]; then
      case " $(docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$c") " in
        *repo-data" "*) cloned=yes; image="\${line#* }" ;;
      esac
    fi
  done < <(docker ps -a --filter ${q(`label=${PROJECT_LABEL}=`)}"$p" --format '{{.Names}}')
  [ -z "$image" ] || echo "${MARK.image} $p $image"
  if [ -n "$image" ] && ! docker run --rm --network none --user 0 --entrypoint sh "$image" -c ${q(TOOLS_IN_CONTAINER)} >/dev/null 2>&1; then echo "${MARK.noTools} $p"; fi
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    key=$(docker volume inspect -f '{{index .Labels "${VOLUME_LABEL}"}}' "$v")
    if [ -z "$image" ]; then echo "${MARK.volume} $p $v $key -"; continue; fi
    echo "${MARK.volume} $p $v $key $(size "$image" "$v")"
  done < <(docker volume ls -q --filter ${q(`label=${PROJECT_LABEL}=`)}"$p")
done
${
  c.gatewayVolume
    ? `if docker inspect gateway >/dev/null 2>&1; then
  tools=none
  if docker inspect ${TOOLS_CONTAINER} >/dev/null 2>&1; then tools=$(docker inspect -f '{{.State.Running}}' ${TOOLS_CONTAINER}); fi
  gimage=$(docker inspect -f '{{.Config.Image}}' gateway)
  echo "${MARK.gateway} $(docker inspect -f '{{.State.Running}}' gateway) $gimage $(size "$gimage" ${q(c.gatewayVolume)}) $tools"
fi
`
    : ""
}`;
}

/** Reads what `observeScript` printed. A volume whose size is `-` (no container to read it with) is an error the caller names. */
export function parseObserved(output: string): Observed {
  const pods = new Map<string, ObservedPod>();
  const pod = (project: string): ObservedPod => {
    let p = pods.get(project);
    if (!p) pods.set(project, (p = { project, containers: [], volumes: [] }));
    return p;
  };
  let gateway: Observed["gateway"];
  for (const line of output.split("\n")) {
    const f = line.trim().split(" ");
    if (f[0] === MARK.container && f.length >= 5)
      pod(f[1]!).containers.push({
        name: f[2]!,
        running: f[3] === "true",
        image: f[4]!,
      });
    else if (f[0] === MARK.volume && f.length >= 5)
      pod(f[1]!).volumes.push({
        name: f[2]!,
        key: f[3]!,
        bytes: f[4] === "-" ? Number.NaN : Number(f[4]),
      });
    else if (f[0] === MARK.image && f.length >= 3) pod(f[1]!).image = f[2]!;
    else if (f[0] === MARK.noTools && f.length >= 2)
      pod(f[1]!).lacksTools = true;
    else if (f[0] === MARK.gateway && f.length >= 5)
      gateway = {
        running: f[1] === "true",
        image: f[2]!,
        bytes: Number(f[3]),
        tools: f[4] === "none" ? undefined : f[4] === "true",
      };
  }
  return { pods: [...pods.values()], gateway };
}

/** Stops the named containers that run (a long grace: a database and an inner Docker shut down cleanly); prints the ones it stopped. */
export function stopScript(containers: readonly string[]): string {
  return `# hq host move: stop what writes to the data being copied
set -u
for c in ${containers.map(shellQuote).join(" ")}; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || echo missing)" = true ] || continue
  docker stop -t 60 "$c" >/dev/null
  echo "${MARK.stopped} $c"
done
`;
}

/** Starts the named containers again: a few passes, because a member that joins another's network needs that one running first. */
export function startScript(containers: readonly string[]): string {
  return `# hq host move --unfreeze: start again what the move stopped
set -u
names=(${containers.map(shellQuote).join(" ")})
for pass in 1 2 3; do
  pending=0
  for c in "\${names[@]}"; do
    docker inspect "$c" >/dev/null 2>&1 || continue
    [ "$(docker inspect -f '{{.State.Running}}' "$c")" = true ] && continue
    docker start "$c" >/dev/null 2>&1 || pending=1
  done
  [ "$pending" = 0 ] && break
  sleep 2
done
for c in "\${names[@]}"; do
  docker inspect "$c" >/dev/null 2>&1 || continue
  if [ "$(docker inspect -f '{{.State.Running}}' "$c")" = true ]; then echo "${MARK.started} $c"; else echo "${MARK.notStarted} $c"; fi
done
`;
}

/** The containers a start script brought up, and the ones that stayed down. */
export function parseStarted(output: string): {
  started: string[];
  notStarted: string[];
} {
  const started: string[] = [];
  const notStarted: string[] = [];
  for (const line of output.split("\n")) {
    if (line.startsWith(`${MARK.started} `))
      started.push(line.slice(MARK.started.length + 1).trim());
    else if (line.startsWith(`${MARK.notStarted} `))
      notStarted.push(line.slice(MARK.notStarted.length + 1).trim());
  }
  return { started, notStarted };
}

/** The containers a stop script stopped. */
export function parseStopped(output: string): string[] {
  return output
    .split("\n")
    .filter((l) => l.startsWith(`${MARK.stopped} `))
    .map((l) => l.slice(MARK.stopped.length + 1).trim());
}

/**
 * The digest of what a volume holds, computed inside a container that mounts it: one line per path
 * (type, mode, owner, link target) and one per file (its SHA-256), sorted, and the hash of both. Run by
 * `sh -c` in the volume's own image, so it uses GNU find and coreutils.
 */
const DIGEST_IN_CONTAINER =
  "cd /v && { find . -mindepth 1 ! -type s -printf '%p|%y|%m|%U|%G|%l\\n' | LC_ALL=C sort; find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2; } | sha256sum | cut -d' ' -f1";

/** `docker run` of `image` with `volume` mounted at /v, as root, no network. */
const runOn = (image: string, volume: string, mode: "ro" | "rw") =>
  `docker run --rm --network none --user 0 -v ${shellQuote(`${volume}:/v${mode === "ro" ? ":ro" : ""}`)}`;

/**
 * Reads one volume: its digest, then its bytes as one gzip tar (owners as numbers), sent in the
 * engine's archive format. The source is only read. Refused, with nothing sent, when the volume is gone
 * or the archive would be more than one copy carries.
 */
export function exportScript(c: { volume: string; image: string }): string {
  const q = shellQuote;
  return `# hq host move: one volume, read
set -euo pipefail
${SUM256_SH}${SEND_ARCHIVE_SH}if ! docker volume inspect ${q(c.volume)} >/dev/null 2>&1; then echo "${MARK.noVolume}"; exit 0; fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
digest=$(${runOn(c.image, c.volume, "ro")} --entrypoint sh ${q(c.image)} -c ${q(DIGEST_IN_CONTAINER)})
echo "${MARK.digest} $digest"
${runOn(c.image, c.volume, "ro")} --entrypoint tar ${q(c.image)} -C /v --numeric-owner -cf - . | gzip -c > "$work/archive"
bytes=$(wc -c < "$work/archive" | tr -d ' ')
if [ "$bytes" -gt ${ARCHIVE_MAX_BYTES} ]; then echo "${MARK.tooBig} $bytes"; exit 0; fi
send_archive "$work/archive"
`;
}

/**
 * Puts one volume in place from its archive, before any container of the pod exists on this host:
 * refused (nothing changed) while a container of the project exists or a volume of that name exists
 * that this move did not make; a volume this move made earlier is removed and made again. The
 * volume carries the compose project's labels and the move's own. The digest it prints is read after
 * the bytes are in, before the clone gets the mark that keeps its checkout once.
 */
export function importScript(c: {
  volume: string;
  project: string;
  key: string;
  image: string;
  moveId: string;
  archive: Buffer;
}): string {
  const q = shellQuote;
  return `# hq host move: one volume, put in place
set -euo pipefail
${SUM256_SH}work=$(mktemp -d)
made=no
finished=no
cleanup() {
  rm -rf "$work"
  if [ "$made" = yes ] && [ "$finished" != yes ]; then docker volume rm ${q(c.volume)} >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
base64 -d > "$work/archive" <<'HQ_VOLUME_ARCHIVE'
${base64Lines(c.archive)}
HQ_VOLUME_ARCHIVE
if [ "$(sum256 "$work/archive")" != "${sumLine(c.archive)}" ]; then echo "${MARK.damaged}"; exit 0; fi
if [ -n "$(docker ps -a -q --filter ${q(`label=${PROJECT_LABEL}=${c.project}`)})" ]; then echo "${MARK.exists} a container of ${c.project}"; exit 0; fi
if docker volume inspect ${q(c.volume)} >/dev/null 2>&1; then
  if [ "$(docker volume inspect -f '{{index .Labels "${MOVE_LABEL}"}}' ${q(c.volume)})" = ${q(c.moveId)} ]; then docker volume rm ${q(c.volume)} >/dev/null
  else echo "${MARK.exists} the volume ${c.volume}"; exit 0; fi
fi
if ! docker image inspect ${q(c.image)} >/dev/null 2>&1; then echo "${MARK.noImage}"; exit 0; fi
docker volume create --label ${q(`${PROJECT_LABEL}=${c.project}`)} --label ${q(`${VOLUME_LABEL}=${c.key}`)} --label ${q(`${MOVE_LABEL}=${c.moveId}`)} ${q(c.volume)} >/dev/null
made=yes
gzip -dc "$work/archive" | docker run --rm -i --network none --user 0 -v ${q(`${c.volume}:/v`)} --entrypoint tar ${q(c.image)} -C /v -x -p --numeric-owner -f -
digest=$(${runOn(c.image, c.volume, "ro")} --entrypoint sh ${q(c.image)} -c ${q(DIGEST_IN_CONTAINER)})
${
  CLONE_KEY.test(c.key)
    ? `# The boot after a move keeps the checkout as the person left it (images/entrypoint.sh), once.
${runOn(c.image, c.volume, "rw")} --entrypoint sh ${q(c.image)} -c 'if [ -d /v/.git ]; then : > /v/.git/hq-keep-checkout; fi'
`
    : ""
}finished=yes
echo "${MARK.imported}"
echo "${MARK.digest} $digest"
`;
}

/**
 * Puts the reader image on a host and checks it has the tools the copy runs: logged in to its registry
 * first when the provision holds a login for it (a private image), then pulled when the host lacks it.
 * Nothing but the image is written. Prints `@@HQ-NO-IMAGE@@` or `@@HQ-NO-TOOLS@@` when it cannot.
 */
export function readerImageScript(c: {
  image: string;
  registry?: Registry | undefined;
}): string {
  const q = shellQuote;
  return `# hq host move: the image that reads and writes the volumes
set -euo pipefail
if ! docker image inspect ${q(c.image)} >/dev/null 2>&1; then
${registryLogin(c.registry, c.image)}  docker pull --quiet ${q(c.image)} >/dev/null 2>&1 || { echo "${MARK.noImage}"; exit 0; }
fi
if ! docker run --rm --network none --user 0 --entrypoint sh ${q(c.image)} -c ${q(TOOLS_IN_CONTAINER)} >/dev/null 2>&1; then echo "${MARK.noTools}"; exit 0; fi
echo "${MARK.ready}"
`;
}

/** Read-only: does the host hold this image already? */
function hasImageScript(image: string): string {
  return `docker image inspect ${shellQuote(image)} >/dev/null 2>&1 && echo "${MARK.hasImage}" || true\n`;
}

type Deps = { ssh: SshRunner; log: (line: string) => void };

/** Whether the host behind `target` holds `image` (read only). */
export async function hostHasImage(
  deps: Deps,
  target: SshTarget,
  image: string,
): Promise<boolean> {
  return (await deps.ssh.run(target, hasImageScript(image), { log: () => {} }))
    .split("\n")
    .some((l) => l.trim() === MARK.hasImage);
}

/** Puts `image` on the host behind `target` for the copy. Throws a plain error when it cannot, before anything is stopped. */
export async function ensureReaderImage(
  deps: Deps,
  target: SshTarget,
  c: { host: string; image: string; registry?: Registry | undefined },
): Promise<void> {
  const out = readMarks(
    await deps.ssh.run(target, readerImageScript(c), { log: () => {} }),
  );
  if (out.has(MARK.noImage))
    throw new ReaderImageMissing(
      `host ${c.host} does not have the image ${c.image} and cannot pull it${c.image.startsWith("localhost/") ? `: it was built on the first host, so build it there (\`hq host images --host ${c.host}\`)` : ": a private image needs the pull token of its registry (`image.pull` of the pod's repository or the host spec)"}; nothing was stopped`,
    );
  if (out.has(MARK.noTools))
    throw new ReaderImageMissing(
      `the image ${c.image} on host ${c.host} lacks a tool the copy runs (GNU tar, find, sha256sum, sort): the pod's volumes are read with its own image, which must be a Debian or Ubuntu one; nothing was stopped`,
    );
  if (!out.has(MARK.ready))
    throw new Error(
      `host move: host ${c.host} did not report the image ${c.image} ready`,
    );
}

/** The image that reads the volumes is not on the host, or cannot read them: a refusal, not a fault. */
export class ReaderImageMissing extends Error {}

/** Runs the read-only observation of `projects` on the host behind `target`. */
export async function observeHost(
  deps: Deps,
  target: SshTarget,
  c: { projects: readonly string[]; gatewayVolume?: string | undefined },
): Promise<Observed> {
  return parseObserved(
    await deps.ssh.run(target, observeScript(c), { log: () => {} }),
  );
}

/** Stops containers; answers the ones it stopped. */
export async function stopContainers(
  deps: Deps,
  target: SshTarget,
  names: readonly string[],
): Promise<string[]> {
  if (!names.length) return [];
  return parseStopped(
    await deps.ssh.run(target, stopScript(names), { log: deps.log }),
  );
}

/** Starts containers again; answers which came up and which did not. */
export async function startContainers(
  deps: Deps,
  target: SshTarget,
  names: readonly string[],
): Promise<{ started: string[]; notStarted: string[] }> {
  if (!names.length) return { started: [], notStarted: [] };
  return parseStarted(
    await deps.ssh.run(target, startScript(names), { log: deps.log }),
  );
}

/** One volume's bytes and digest, read off the host behind `target`. */
export async function exportVolume(
  deps: Deps,
  target: SshTarget,
  c: { host: string; volume: string; image: string },
): Promise<{ archive: Buffer; digest: string }> {
  const verb = "host move";
  const out = readMarks(
    await deps.ssh.run(target, exportScript(c), {
      log: archiveQuiet(deps.log),
    }),
  );
  if (out.has(MARK.noVolume))
    throw new Error(
      `${verb}: host ${c.host} has no volume ${c.volume} any more; nothing was written`,
    );
  const big = out.value(MARK.tooBig);
  if (big !== undefined)
    throw new Error(
      `${verb}: the volume ${c.volume} on host ${c.host} packs to ${sizeOf(Number(big))}, more than one copy carries (${sizeOf(ARCHIVE_MAX_BYTES)}); copy it on the host instead`,
    );
  const archive = receivedArchive(
    out,
    (expected, arrived) =>
      `${verb}: the archive of ${c.volume} from host ${c.host} did not arrive intact (the host sent ${expected}, this end read ${arrived}); nothing was written. Run it again`,
  );
  const digest = out.value(MARK.digest);
  if (!archive || !digest)
    throw new Error(`${verb}: host ${c.host} sent no archive of ${c.volume}`);
  return { archive, digest };
}

/** Why a volume was not put in place: something of a person's is in the way. */
export class VolumeInTheWay extends Error {}

/** Puts `archive` in place as `volume` on the host behind `target`; answers the digest read there. */
export async function importVolume(
  deps: Deps,
  target: SshTarget,
  c: {
    host: string;
    volume: string;
    project: string;
    key: string;
    image: string;
    moveId: string;
    archive: Buffer;
  },
): Promise<{ digest: string }> {
  const verb = "host move";
  if (!isGzip(c.archive) || c.archive.length > ARCHIVE_MAX_BYTES)
    throw new Error(
      `${verb}: the archive of ${c.volume} is not one this engine wrote`,
    );
  if (!unpacks(c.archive))
    throw new Error(
      `${verb}: the archive of ${c.volume} is cut short or unpacks to more than ${sizeOf(UNPACKED_MAX_BYTES)}`,
    );
  const out = readMarks(
    await deps.ssh.run(target, importScript(c), {
      log: archiveQuiet(deps.log),
    }),
  );
  if (out.has(MARK.damaged))
    throw new Error(
      `${verb}: the archive of ${c.volume} did not reach host ${c.host} intact (its SHA-256 differs there); nothing was written. Run it again`,
    );
  const inTheWay = out.value(MARK.exists);
  if (inTheWay !== undefined)
    throw new VolumeInTheWay(
      `${verb}: host ${c.host} has ${inTheWay}, and a move never writes over data or under a container that exists; nothing was written. Remove it there (\`hq container purge\`) or choose another target`,
    );
  if (out.has(MARK.noImage))
    throw new Error(
      `${verb}: host ${c.host} does not have the image ${c.image}, which reads and writes the volumes (the move puts it there before it stops anything): run the move again`,
    );
  const digest = out.value(MARK.digest);
  if (!out.has(MARK.imported) || !digest)
    throw new Error(
      `${verb}: host ${c.host} did not finish putting ${c.volume} in place`,
    );
  return { digest };
}
