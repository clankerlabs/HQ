import { openState, withHostShell } from "../host/engine.js";
import {
  ARCHIVE_MAX_BYTES,
  archiveQuiet,
  base64Lines,
  isGzip,
  readMarks,
  receivedArchive,
  SEND_ARCHIVE_SH,
  sha256,
  sizeOf,
  SUM256_SH,
  sumLine,
  unpacks,
  UNPACKED_MAX_BYTES,
} from "../host/archive-wire.js";
import { shellQuote } from "../host/shell.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import { projectName } from "../plan.js";
import type { StateObjects } from "../providers/state/objects.js";
import { containerName } from "../runtime/compose/render.js";
import { assertRuntimeBuilt } from "../runtime/index.js";
import { normaliseRepoUrl } from "../schema/fleet.js";
import type { HostSpec } from "../schema/host.js";
import { registryHost } from "../schema/safe.js";
import type { ContainerDeps } from "./deps.js";
import type { PodInput, VerbInput } from "./lifecycle.js";

/**
 * POD CHECKPOINTS: one developer container, saved and put back, on the same host or another.
 *
 * `container checkpoint` takes one; `container provision --from-checkpoint <id>` starts a container
 * from one. Nothing takes one on its own: a checkpoint is explicit, and a person holds at most
 * `CHECKPOINTS_PER_PERSON` (a new one is refused at the cap; `container checkpoint delete` makes
 * room).
 *
 * What one holds, for the container it is taken of (a lone container's `app`, or one member of a
 * pod):
 *   - the IMAGE COMMIT: the container is committed (`docker commit`) and what it changed in its image
 *     is packed (`image/changes.tar`, the paths `docker diff` names, from the commit, owners kept;
 *     `image/deleted`, the paths it removed). The image it was made from is named, not copied: a
 *     restore starts from that image, applies the changes and commits the result. Paths under a
 *     mount, and the runtime's own (`/proc`, `/sys`, `/dev`, `/run`, `/tmp`, the resolver files),
 *     are never part of it;
 *   - two volumes, whole: the clone (`repo-data`) and the database (`postgres-data`). The others
 *     are left on purpose: the tailnet device's state (a second device with the same identity), the
 *     ssh keys (a provision writes them) and the inner Docker's data (images it pulls again).
 *
 * The container is stopped while it is read (a database's files are consistent only then) and
 * started again as soon as the copy is made, whatever happens. A boot refreshes a clean clone to
 * its default branch (images/entrypoint.sh); the checkpoint leaves `.git/hq-keep-checkout` in the
 * clone it copies, so the boot after it (that container's, or a restored one's) keeps the branch
 * and commit the checkpoint holds, once.
 *
 * THE FORMAT is the gateway backup's (host/archive-wire.ts): one gzip tar, its SHA-256 and length
 * beside it, at most 256 MiB, never logged. It is kept in the host's STATE HOME, beside the
 * infrastructure binary's own objects, under a kind the binary never reads:
 * `hq-checkpoints/<login>/<id>.tar.gz`, and `<id>.json` (what it holds, its sum: what `list`
 * reads). A host whose state is in the same home (the same Cloudflare account's bucket, or the
 * same folder) can restore it; a checkpoint goes back only to the pod of the person it was taken
 * from.
 *
 * A restore refuses a host where the container or either volume already exists: it never writes
 * over a person's data. The image it makes is `localhost/hq-checkpoint/<id>:1`, never pulled, and
 * the container keeps running it: a later provision (plain, or for another member of the pod) reads
 * the image the container runs and keeps it, until the container is purged. A retry of the same
 * checkpoint after a provision that failed reuses what the first run made, and a provision that
 * failed before the container existed removes what the restore made (container/lifecycle.ts).
 *
 * What a checkpoint never holds is what the engine wrote into the container for its own boot, which
 * a person would be handed with the archive: the broker credential file in the home
 * (`.config/factory/broker.env`, the capability and the gateway's Access token) and the env file in
 * the clone (the resolved `env.secrets`). The next boot writes both again.
 *
 * A container that itself runs a restored image is not checkpointed: `docker diff` is taken against
 * that image, so the archive would hold only what changed since the restore, and a host without the
 * first checkpoint's image could not rebuild it.
 */

/** In the clone's `.git`: the next boot keeps the checkout as it is (images/entrypoint.sh reads it). */
export const KEEP_CHECKOUT = ".git/hq-keep-checkout";

/** The most checkpoints one person holds in a state home. */
export const CHECKPOINTS_PER_PERSON = 5;

/** The kind the engine's checkpoints are kept under in the state home. */
const CHECKPOINT_KIND = "hq-checkpoints";

/** `alice-hello-20261218t001500z`: a project, a member's service, a UTC time. */
const ID = /^[a-z0-9][a-z0-9-]{0,119}$/;

/** What a checkpoint is taken of, or put back into: one developer container. */
export interface CheckpointSubject {
  /** The compose project; the volumes are `<project>_<key>`. */
  project: string;
  /** The Docker name of the container. */
  container: string;
  /** The member's service in a pod; absent for a lone container. */
  service?: string | undefined;
  repo: { name: string; slug?: string | undefined; url?: string | undefined };
  /** The compose volume keys of the two volumes a checkpoint holds. */
  volumes: { clone: string; database: string };
  /**
   * The env file the container writes at boot, relative to the clone (`env.file`): resolved secrets
   * live in it, so a checkpoint leaves it out of the clone's copy.
   */
  envFile?: string | undefined;
}

/** `<id>.json`: what a checkpoint holds, written after its archive. */
export interface CheckpointMeta {
  version: 1;
  id: string;
  /** The person it belongs to (lowercase GitHub login). */
  user: string;
  /** The host it was taken on. */
  host: string;
  project: string;
  container: string;
  repo: CheckpointSubject["repo"];
  /** The image the container ran: the changes apply to it. */
  image: string;
  createdAt: string;
  archive: { sha256: string; bytes: number };
  holds: {
    /** Paths the container added or changed in its image, and removed. */
    changed: number;
    deleted: number;
    /** Bytes, before compression. */
    changes: number;
    clone: number;
    database: number;
  };
}

const MARK = {
  noContainer: "@@HQ-NO-CONTAINER@@",
  noVolume: "@@HQ-NO-VOLUME@@",
  badImage: "@@HQ-BAD-IMAGE@@",
  image: "@@HQ-IMAGE@@",
  holds: "@@HQ-HOLDS@@",
  tooBig: "@@HQ-TOO-BIG@@",
  damaged: "@@HQ-DAMAGED@@",
  exists: "@@HQ-EXISTS@@",
  noBase: "@@HQ-NO-BASE@@",
  restored: "@@HQ-RESTORED@@",
  reused: "@@HQ-REUSED@@",
  kept: "@@HQ-KEPT@@",
  restoredImage: "@@HQ-RESTORED-IMAGE@@",
  running: "@@HQ-CHECKPOINT-IMAGES@@",
} as const;

const login = (user: string) => user.toLowerCase();

/** `hq-checkpoints/<login>/` */
const prefixOf = (user: string) => `${CHECKPOINT_KIND}/${login(user)}/`;
const metaKey = (user: string, id: string) => `${prefixOf(user)}${id}.json`;
const archiveKey = (user: string, id: string) =>
  `${prefixOf(user)}${id}.tar.gz`;

/** The Docker name of a compose volume: `<project>_<key>` (render.ts's contract). */
const volumeName = (project: string, key: string): string =>
  `${project}_${key}`;

/** What every image a restore makes is named under: `localhost/`, so nothing ever pulls it. */
const RESTORED_IMAGES = "localhost/hq-checkpoint/";

/** What a restore's image is named: the prefix, an id and the one tag. */
const RESTORED_IMAGE = /^localhost\/hq-checkpoint\/[a-z0-9][a-z0-9-]*:1$/;

/** The image a restore makes. */
const restoredImage = (id: string): string => `${RESTORED_IMAGES}${id}:1`;

/** The label on what a restore makes (its image and its two volumes): the checkpoint's id. */
const LABEL = "hq.checkpoint";

/** A new id: the subject and the time, lowercase (a Docker tag and a state key take it). */
export function checkpointId(subject: CheckpointSubject, now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "z")
    .replace(/[-:]/g, "")
    .toLowerCase();
  const id =
    `${subject.project}${subject.service ? `-${subject.service}` : ""}-${stamp}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-");
  if (!ID.test(id))
    throw new Error(`checkpoint: \`${id}\` is not a checkpoint id`);
  return id;
}

function assertCheckpointId(id: string): void {
  if (!ID.test(id))
    throw new Error(
      `\`${id}\` is not a checkpoint id (\`container checkpoint list\` names them)`,
    );
}

const isPod = (input: VerbInput): input is PodInput =>
  "kind" in input && input.kind === "pod";

/**
 * The container a checkpoint is taken of: a lone container's, or the pod member `entry` names
 * (else the pod's selected one, else its only one).
 */
export function checkpointSubject(
  input: VerbInput,
  entry?: string,
): CheckpointSubject {
  if (!isPod(input)) {
    const project = projectName(input.manifest, input.user);
    const id = normaliseRepoUrl(input.manifest.repo.url ?? "");
    return {
      project,
      container: containerName(project),
      repo: {
        name: input.manifest.repo.name,
        ...(input.fleet?.slug || id?.slug
          ? { slug: input.fleet?.slug ?? id?.slug }
          : {}),
        ...(input.manifest.repo.url ? { url: input.manifest.repo.url } : {}),
      },
      volumes: { clone: "repo-data", database: "postgres-data" },
      envFile: input.manifest.env.file,
    };
  }
  const wanted = entry ?? input.entry ?? input.pod.selected;
  const member =
    input.members.find((m) => m.plan.slug === wanted) ??
    (input.members.length === 1 ? input.members[0] : undefined);
  if (!member)
    throw new Error(
      `container checkpoint: ${wanted ? `${wanted} is not a container member of the pod` : "the pod has several members"}; name one with --entry <owner/name> (${input.members.map((m) => m.plan.slug).join(", ")})`,
    );
  return memberSubject(
    input.pod.project,
    member.plan,
    member.manifest.env.file,
  );
}

/** One member of a pod as a checkpoint's subject. */
function memberSubject(
  project: string,
  plan: {
    slug: string;
    url: string;
    name: string;
    service: string;
    container: string;
  },
  envFile?: string,
): CheckpointSubject {
  return {
    project,
    container: plan.container,
    service: plan.service,
    repo: { name: plan.name, slug: plan.slug, url: plan.url },
    volumes: {
      clone: `${plan.service}-repo-data`,
      database: `${plan.service}-postgres-data`,
    },
    ...(envFile ? { envFile } : {}),
  };
}

/**
 * Paths a checkpoint never carries from the image: the runtime's own, what Docker writes for each
 * start, and the credential file the boot writes into the home (it holds the broker capability).
 */
const SKIPPED_PATHS =
  "^/(proc|sys|dev|run|tmp|var/run|var/tmp)(/|$)|^/etc/(hostname|hosts|resolv[.]conf)$|^/[.]dockerenv$|/[.]config/factory/broker[.]env$";

/** The clone's copy leaves the env file out: `tar` options, an exact path from the clone's root. */
function cloneExcludes(envFile: string | undefined): string {
  const rel = envFile?.replace(/^(\.\/)+/, "");
  return rel
    ? `--anchored --no-wildcards --exclude=${shellQuote(`./${rel}`)} `
    : "";
}

/**
 * The script that takes a checkpoint of `subject` on the host: it prints the image the container
 * runs and what the checkpoint holds, then the archive (host/archive-wire.ts). `head` is the
 * archive's own `checkpoint.json` up to the image, which only the host knows.
 */
export function checkpointScript(c: {
  subject: CheckpointSubject;
  id: string;
  head: string;
}): string {
  const { subject } = c;
  const q = shellQuote;
  const clone = volumeName(subject.project, subject.volumes.clone);
  const database = volumeName(subject.project, subject.volumes.database);
  return `# hq container checkpoint: the container is stopped while it is read, and started again
set -euo pipefail
c=${q(subject.container)}
if ! docker inspect "$c" >/dev/null 2>&1; then echo "${MARK.noContainer}"; exit 0; fi
for v in ${q(clone)} ${q(database)}; do
  if ! docker volume inspect "$v" >/dev/null 2>&1; then echo "${MARK.noVolume} $v"; exit 0; fi
done
image=$(docker inspect -f '{{.Config.Image}}' "$c")
case "$image" in ""|*[!A-Za-z0-9._:/@-]*) echo "${MARK.badImage}"; exit 0 ;; esac
# A container of a restored image: its diff is against that image, so it would miss the first checkpoint's changes.
case "$image" in ${RESTORED_IMAGES}*) echo "${MARK.restoredImage} $image"; exit 0 ;; esac
running=$(docker inspect -f '{{.State.Running}}' "$c")
snap=${q(`localhost/hq-checkpoint-take/${c.id}:1`)}
work=$(mktemp -d)
again() {
  if [ "$running" = true ] && [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" != true ]; then docker start "$c" >/dev/null; fi
}
cleanup() {
  rm -rf "$work"
  docker image rm "$snap" >/dev/null 2>&1 || true
  again
}
trap cleanup EXIT
${SUM256_SH}${SEND_ARCHIVE_SH}if [ "$running" = true ]; then docker stop "$c" >/dev/null; fi
mkdir -p "$work/c/image" "$work/c/volumes"
# What the container changed in its image, apart from what sits under a mount and the runtime's own.
docker inspect -f '{{range .Mounts}}{{println .Destination}}{{end}}' "$c" > "$work/mounts"
docker diff "$c" > "$work/diff"
: > "$work/changed"
: > "$work/c/image/deleted"
awk -v changed="$work/changed" -v deleted="$work/c/image/deleted" -v rt='${SKIPPED_PATHS}' '
  NR == FNR { if ($0 != "") m[n++] = $0; next }
  {
    k = substr($0, 1, 1); p = substr($0, 3)
    if (p ~ rt) next
    for (i = 0; i < n; i++) if (p == m[i] || index(p, m[i] "/") == 1) next
    if (k == "D") print p >> deleted; else print substr(p, 2) >> changed
  }' "$work/mounts" "$work/diff"
# The image commit, and the changed paths packed from it (owners kept).
docker commit "$c" "$snap" >/dev/null
docker run --rm -i --network none --user 0 --entrypoint tar "$snap" -C / --numeric-owner --no-recursion -cf - -T - < "$work/changed" > "$work/c/image/changes.tar"
# The boot after this one (this container's, or a restored one's) keeps the clone's branch and commit.
docker run --rm --network none --user 0 -v "${clone}:/v" --entrypoint sh "$snap" -c 'if [ -d /v/.git ]; then : > /v/${KEEP_CHECKOUT}; fi'
docker run --rm --network none --user 0 -v "${clone}:/v:ro" --entrypoint tar "$snap" -C /v --numeric-owner ${cloneExcludes(subject.envFile)}-cf - . > "$work/c/volumes/clone.tar"
docker run --rm --network none --user 0 -v "${database}:/v:ro" --entrypoint tar "$snap" -C /v --numeric-owner -cf - . > "$work/c/volumes/database.tar"
docker image rm "$snap" >/dev/null 2>&1 || true
# The copy is made: the container runs again before the archive is packed and sent.
again
printf '%s,"image":"%s"}\\n' ${q(c.head)} "$image" > "$work/c/checkpoint.json"
size() { wc -c < "$1" | tr -d ' '; }
changes=$(size "$work/c/image/changes.tar"); cl=$(size "$work/c/volumes/clone.tar"); db=$(size "$work/c/volumes/database.tar")
echo "${MARK.image} $image"
echo "${MARK.holds} $(wc -l < "$work/changed" | tr -d ' ') $(wc -l < "$work/c/image/deleted" | tr -d ' ') $changes $cl $db"
if [ $((changes + cl + db)) -gt ${UNPACKED_MAX_BYTES} ]; then echo "${MARK.tooBig} $((changes + cl + db))"; exit 0; fi
tar -czf "$work/archive" -C "$work/c" checkpoint.json image volumes
if [ "$(size "$work/archive")" -gt ${ARCHIVE_MAX_BYTES} ]; then echo "${MARK.tooBig} $(size "$work/archive")"; exit 0; fi
send_archive "$work/archive"
`;
}

/** The names a checkpoint archive holds, and nothing else (`checkpointScript` packs them). */
const ARCHIVE_NAMES = [
  "checkpoint.json",
  "image/",
  "image/changes.tar",
  "image/deleted",
  "volumes/",
  "volumes/clone.tar",
  "volumes/database.tar",
];

/**
 * The script that puts `archive` in place on a host, for `subject`: the image (`base` plus the
 * changes, committed as `restoredImage(id)`) and the two volumes, made under the compose project's
 * names so the provision that follows takes them as its own. Refused, with nothing changed, when the
 * container or a volume exists; what it made is removed again when it fails. It takes a restore a
 * run of the same checkpoint already made (the image and both volumes carry the checkpoint's label,
 * and the container is absent or runs that image) as it is, and makes nothing: that is a retry.
 * `registry` is logged in to before the base image is pulled, when the image is that registry's.
 */
export function restoreScript(c: {
  subject: CheckpointSubject;
  id: string;
  base: string;
  archive: Buffer;
  registry?: Registry | undefined;
}): string {
  const { subject } = c;
  const q = shellQuote;
  const vols = [
    ["clone", subject.volumes.clone],
    ["database", subject.volumes.database],
  ] as const;
  const image = restoredImage(c.id);
  // Inside the container made from the base image: the removals, then the changes, as root.
  const inner = `set -e
if [ -s /.hq-checkpoint/deleted ]; then while IFS= read -r p; do rm -rf -- "$p"; done < /.hq-checkpoint/deleted; fi
tar -x -p --numeric-owner -C / -f /.hq-checkpoint/changes.tar
rm -rf /.hq-checkpoint`;
  return `# hq container provision --from-checkpoint: the container's image and volumes, before it starts
set -euo pipefail
${SUM256_SH}work=$(mktemp -d)
# What this run made, removed again when it does not finish: never anything it found.
made=""
made_image=no
finished=no
tmpc=""
image=${q(image)}
cleanup() {
  rm -rf "$work"
  if [ -n "$tmpc" ]; then docker rm -f "$tmpc" >/dev/null 2>&1 || true; fi
  if [ "$finished" != yes ]; then
    for v in $made; do docker volume rm "$v" >/dev/null 2>&1 || true; done
    if [ "$made_image" = yes ]; then docker image rm "$image" >/dev/null 2>&1 || true; fi
  fi
}
trap cleanup EXIT
base64 -d > "$work/archive" <<'HQ_CHECKPOINT_ARCHIVE'
${base64Lines(c.archive)}
HQ_CHECKPOINT_ARCHIVE
if [ "$(sum256 "$work/archive")" != "${sumLine(c.archive)}" ]; then echo "${MARK.damaged}"; exit 0; fi
# A retry: what an earlier run of this checkpoint made is there, and nothing runs on it but its own container.
mine=yes
[ "$(docker image inspect -f '{{index .Config.Labels "${LABEL}"}}' "$image" 2>/dev/null || true)" = ${q(c.id)} ] || mine=no
${vols
  .map(
    ([, key]) =>
      `[ "$(docker volume inspect -f '{{index .Labels "${LABEL}"}}' ${q(volumeName(subject.project, key))} 2>/dev/null || true)" = ${q(c.id)} ] || mine=no`,
  )
  .join("\n")}
cur=$(docker container inspect -f '{{.Config.Image}}' ${q(subject.container)} 2>/dev/null || true)
if [ "$mine" = yes ] && { [ -z "$cur" ] || [ "$cur" = "$image" ]; }; then echo "${MARK.reused} $image"; exit 0; fi
if docker inspect ${q(subject.container)} >/dev/null 2>&1; then echo "${MARK.exists} container ${subject.container}"; exit 0; fi
${vols
  .map(
    ([, key]) =>
      `if docker volume inspect ${q(volumeName(subject.project, key))} >/dev/null 2>&1; then echo "${MARK.exists} volume ${volumeName(subject.project, key)}"; exit 0; fi`,
  )
  .join("\n")}
# Only the names a checkpoint holds.
tar -tzf "$work/archive" > "$work/names"
while IFS= read -r n; do
  case "$n" in ${ARCHIVE_NAMES.join("|")}) ;; *) echo "${MARK.damaged}"; exit 0 ;; esac
done < "$work/names"
mkdir "$work/x"
tar -xzf "$work/archive" -C "$work/x"
base=${q(c.base)}
if ! docker image inspect "$base" >/dev/null 2>&1; then
  case "$base" in localhost/*) echo "${MARK.noBase}"; exit 0 ;; esac
${registryLogin(c.registry, c.base)}  docker pull --quiet "$base" >/dev/null 2>"$work/err" || { echo "${MARK.noBase}"; exit 0; }
fi
docker image rm "$image" >/dev/null 2>&1 || true
# The image: the base, the container's removals and changes, committed with the base's own start.
tmpc=$(docker create --network none --user 0 --entrypoint /bin/sh "$base" -c ${q(inner)})
docker cp "$work/x/image/." "$tmpc:/.hq-checkpoint"
if ! docker start -a "$tmpc" >"$work/out" 2>&1; then cat "$work/out" >&2; exit 1; fi
cfg=$(docker image inspect -f '{{json .Config}}' "$base")
# No entrypoint is [""] (an empty one, which Docker runs as none): an empty list would keep this container's.
ep=$(printf '%s' "$cfg" | jq -c 'if (.Entrypoint // []) == [] then [""] else .Entrypoint end')
cmd=$(printf '%s' "$cfg" | jq -c '.Cmd // []')
user=$(printf '%s' "$cfg" | jq -r '.User // ""')
docker commit --change "ENTRYPOINT $ep" --change "CMD $cmd" --change "USER \${user:-root}" --change ${q(`LABEL hq.checkpoint=${c.id}`)} "$tmpc" "$image" >/dev/null
made_image=yes
docker rm "$tmpc" >/dev/null; tmpc=""
# The volumes, under the compose project's names and labels, filled as root with owners kept.
${vols
  .map(([part, key]) => {
    const v = volumeName(subject.project, key);
    return `docker volume create --label com.docker.compose.project=${q(subject.project)} --label com.docker.compose.volume=${q(key)} --label ${q(`${LABEL}=${c.id}`)} ${q(v)} >/dev/null
made="$made ${v}"
docker run --rm -i --network none --user 0 -v ${q(`${v}:/v`)} --entrypoint tar "$image" -C /v -x -p --numeric-owner -f - < "$work/x/volumes/${part}.tar"`;
  })
  .join("\n")}
finished=yes
echo "${MARK.restored} $image"
`;
}

/** A registry login for the base image's own registry, or nothing (a token goes only where it belongs). */
export function registryLogin(
  registry: Registry | undefined,
  image: string,
): string {
  if (!registry || registryHost(image) !== registry.host) return "";
  // Token over stdin, never on the command line (readable in `ps`).
  return `  printf '%s' ${shellQuote(registry.token)} | docker login ${shellQuote(registry.host)} -u ${shellQuote(registry.user)} --password-stdin >/dev/null\n`;
}

/** A registry login the provision uses: the host, the user and the token. */
export interface Registry {
  host: string;
  user: string;
  token: string;
}

/**
 * The script that removes what a restore made when the provision after it failed: the image and the
 * two volumes that carry the checkpoint's label, and only while the container does not exist (a
 * container that was created owns them, and what it holds is a person's now).
 */
export function discardScript(c: {
  subject: CheckpointSubject;
  id: string;
}): string {
  const { subject } = c;
  const q = shellQuote;
  const vs = [subject.volumes.clone, subject.volumes.database].map((k) =>
    q(volumeName(subject.project, k)),
  );
  return `# hq container provision --from-checkpoint failed after the restore: take back what the restore made
set -u
if docker container inspect ${q(subject.container)} >/dev/null 2>&1; then echo "${MARK.kept}"; exit 0; fi
for v in ${vs.join(" ")}; do
  if [ "$(docker volume inspect -f '{{index .Labels "${LABEL}"}}' "$v" 2>/dev/null || true)" = ${q(c.id)} ]; then docker volume rm "$v" >/dev/null 2>&1 || true; fi
done
image=${q(restoredImage(c.id))}
if [ "$(docker image inspect -f '{{index .Config.Labels "${LABEL}"}}' "$image" 2>/dev/null || true)" = ${q(c.id)} ]; then docker image rm "$image" >/dev/null 2>&1 || true; fi
echo "${MARK.restored}"
`;
}

// ── the state home ───────────────────────────────────────────────────────────

function parseMeta(text: string, key: string): CheckpointMeta {
  let m: CheckpointMeta;
  try {
    m = JSON.parse(text) as CheckpointMeta;
  } catch {
    throw new Error(`checkpoint ${key} is not JSON`);
  }
  if (
    m?.version !== 1 ||
    typeof m.id !== "string" ||
    !ID.test(m.id) ||
    typeof m.user !== "string" ||
    typeof m.image !== "string" ||
    typeof m.archive?.sha256 !== "string"
  )
    throw new Error(`checkpoint ${key} is not one this engine wrote`);
  return m;
}

/** The person's checkpoints in the state home, oldest first. */
export async function listCheckpoints(
  store: StateObjects,
  user: string,
): Promise<CheckpointMeta[]> {
  const keys = (await store.list(prefixOf(user))).filter((k) =>
    k.endsWith(".json"),
  );
  const out: CheckpointMeta[] = [];
  for (const k of keys) {
    const bytes = await store.get(k);
    if (bytes) out.push(parseMeta(bytes.toString("utf8"), k));
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** One of the person's checkpoints, with its archive, checked against its sum. */
export async function readCheckpoint(
  store: StateObjects,
  user: string,
  id: string,
): Promise<{ meta: CheckpointMeta; archive: Buffer }> {
  assertCheckpointId(id);
  const metaBytes = await store.get(metaKey(user, id));
  if (!metaBytes)
    throw new Error(
      `${login(user)} has no checkpoint ${id} in ${store.where} (\`container checkpoint list\` names theirs; a checkpoint goes back only to its own person's pod)`,
    );
  const meta = parseMeta(metaBytes.toString("utf8"), metaKey(user, id));
  if (meta.user !== login(user) || meta.id !== id)
    throw new Error(
      `checkpoint ${id} in ${store.where} says it is ${meta.user}'s ${meta.id}, not ${login(user)}'s ${id}`,
    );
  const archive = await store.get(archiveKey(user, id));
  if (!archive)
    throw new Error(
      `checkpoint ${id} has no archive in ${store.where} (it was removed, or its upload did not finish): delete it with \`container checkpoint delete\``,
    );
  if (
    sha256(archive) !== meta.archive.sha256 ||
    archive.length !== meta.archive.bytes ||
    !isGzip(archive) ||
    !unpacks(archive)
  )
    throw new Error(
      `checkpoint ${id}'s archive in ${store.where} is not the one it was written with (its SHA-256 or length differs, or it does not unpack); nothing was changed`,
    );
  return { meta, archive };
}

export async function deleteCheckpoint(
  store: StateObjects,
  user: string,
  id: string,
): Promise<boolean> {
  assertCheckpointId(id);
  const had = (await store.get(metaKey(user, id))) !== undefined;
  // The description first: a checkpoint without it is never listed, nor restored.
  await store.delete(metaKey(user, id));
  await store.delete(archiveKey(user, id));
  return had;
}

/** The state home's objects for `spec`'s host. */
export async function checkpointStore(
  spec: HostSpec,
  deps: Pick<ContainerDeps, "env" | "fetch">,
): Promise<StateObjects> {
  const state = await openState(spec, deps);
  return state.objects({ fetch: deps.fetch as typeof fetch });
}

// ── take one ─────────────────────────────────────────────────────────────────

/** Reads the checkpoint of `subject` off the host behind `target` (the container is stopped for it). */
export async function takeCheckpoint(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
  c: { subject: CheckpointSubject; id: string; head: string },
): Promise<{
  archive: Buffer;
  image: string;
  holds: CheckpointMeta["holds"];
}> {
  const verb = "container checkpoint";
  const out = readMarks(
    await deps.ssh.run(target, checkpointScript(c), {
      log: archiveQuiet(deps.log),
    }),
  );
  if (out.has(MARK.noContainer))
    throw new Error(
      `${verb}: host ${spec.id} has no container ${c.subject.container}: provision it first`,
    );
  const missing = out.value(MARK.noVolume);
  if (missing !== undefined)
    throw new Error(
      `${verb}: host ${spec.id} has no volume ${missing} for ${c.subject.container}; nothing was stopped`,
    );
  if (out.has(MARK.badImage))
    throw new Error(
      `${verb}: ${c.subject.container} on host ${spec.id} runs an image whose name this engine does not take; nothing was stopped`,
    );
  const restoredFrom = out.value(MARK.restoredImage);
  if (restoredFrom !== undefined)
    throw new Error(
      `${verb}: ${c.subject.container} on host ${spec.id} runs ${restoredFrom}, the image a checkpoint restore made, and a checkpoint of it would hold only what changed since that restore (not what the first checkpoint held, which a host without that image could not rebuild); nothing was stopped. Keep the checkpoint it was started from, and take a new one of a container that runs its repository's image`,
    );
  const image = out.value(MARK.image) ?? "";
  const [changed, deleted, changes, clone, database] = (
    out.value(MARK.holds) ?? ""
  )
    .split(" ")
    .map(Number);
  const holds = {
    changed: changed ?? 0,
    deleted: deleted ?? 0,
    changes: changes ?? 0,
    clone: clone ?? 0,
    database: database ?? 0,
  };
  const big = out.value(MARK.tooBig);
  if (big !== undefined)
    throw new Error(
      `${verb}: ${c.subject.container}'s checkpoint is ${sizeOf(Number(big))} (its image changes ${sizeOf(holds.changes)}, the clone ${sizeOf(holds.clone)}, the database ${sizeOf(holds.database)}), more than one checkpoint carries (${sizeOf(ARCHIVE_MAX_BYTES)} packed, ${sizeOf(UNPACKED_MAX_BYTES)} unpacked); nothing was kept. The container runs again`,
    );
  const archive = receivedArchive(
    out,
    (expected, arrived) =>
      `${verb}: the archive from host ${spec.id} did not arrive intact (the host sent ${expected}, this end read ${arrived}); nothing was kept. Run it again`,
  );
  if (!archive) throw new Error(`${verb}: host ${spec.id} sent no archive`);
  return { archive, image, holds };
}

/** `container checkpoint`: a new checkpoint of the subject, kept in the state home. */
export async function createCheckpoint(
  input: VerbInput,
  deps: ContainerDeps,
  opts: { entry?: string | undefined } = {},
): Promise<{ meta: CheckpointMeta; where: string; held: number }> {
  const { spec } = input;
  assertRuntimeBuilt(spec);
  const subject = checkpointSubject(input, opts.entry);
  const store = await checkpointStore(spec, deps);
  // The cap is asked before anything on the host is stopped.
  const held = await listCheckpoints(store, input.user);
  if (held.length >= CHECKPOINTS_PER_PERSON)
    throw new Error(
      `container checkpoint: ${login(input.user)} holds ${held.length} checkpoints, the most one person keeps (${CHECKPOINTS_PER_PERSON}); nothing was stopped. Delete one first: \`hq container checkpoint delete --host ${spec.id} --user ${input.user} --id <id>\` (${held.map((m) => m.id).join(", ")})`,
    );
  const now = deps.now();
  const id = checkpointId(subject, now);
  const base = {
    version: 1 as const,
    id,
    user: login(input.user),
    host: spec.id,
    project: subject.project,
    container: subject.container,
    repo: subject.repo,
    createdAt: now.toISOString(),
  };
  // checkpoint.json inside the archive: this, and the image the host names.
  const head = JSON.stringify(base).replace(/}$/, "");
  const taken = await withHostShell(
    spec,
    deps,
    "container checkpoint",
    (target) => takeCheckpoint(spec, deps, target, { subject, id, head }),
  );
  const meta: CheckpointMeta = {
    ...base,
    image: taken.image,
    archive: { sha256: sha256(taken.archive), bytes: taken.archive.length },
    holds: taken.holds,
  };
  // The archive first, its description last: a checkpoint is listed only once both are there.
  await store.put(archiveKey(input.user, id), taken.archive);
  await store.put(
    metaKey(input.user, id),
    Buffer.from(`${JSON.stringify(meta, null, 2)}\n`),
  );
  return { meta, where: store.where, held: held.length + 1 };
}

// ── put one back ─────────────────────────────────────────────────────────────

/** A checkpoint read for a provision: what it holds, its archive, and the container it goes into. */
export interface CheckpointRestore {
  meta: CheckpointMeta;
  archive: Buffer;
  subject: CheckpointSubject;
  /** `restoredImage(meta.id)`: the image the container runs. */
  image: string;
}

/** Same repository: the slug when both name one, else the name (and the URL when both have one). */
function sameRepo(
  a: CheckpointSubject["repo"],
  b: CheckpointSubject["repo"],
): boolean {
  if (a.slug && b.slug) return a.slug.toLowerCase() === b.slug.toLowerCase();
  if (a.url && b.url) {
    const x = normaliseRepoUrl(a.url)?.url ?? a.url;
    const y = normaliseRepoUrl(b.url)?.url ?? b.url;
    if (x !== y) return false;
  }
  return a.name === b.name;
}

/**
 * Reads checkpoint `id` for the provision of `input`, before anything on the host changes: it must
 * be this person's, and of a repository this provision runs (a lone container's, or a pod member's).
 */
export async function checkpointForProvision(
  input: VerbInput,
  deps: Pick<ContainerDeps, "env" | "fetch">,
  id: string,
): Promise<CheckpointRestore> {
  assertRuntimeBuilt(input.spec);
  const store = await checkpointStore(input.spec, deps);
  const { meta, archive } = await readCheckpoint(store, input.user, id);
  let subject: CheckpointSubject | undefined;
  if (isPod(input)) {
    const m = input.members.find((x) =>
      sameRepo(meta.repo, {
        name: x.manifest.repo.name,
        slug: x.plan.slug,
        url: x.plan.url,
      }),
    );
    subject =
      m && memberSubject(input.pod.project, m.plan, m.manifest.env.file);
  } else {
    const s = checkpointSubject(input);
    subject = sameRepo(meta.repo, s.repo) ? s : undefined;
  }
  if (!subject)
    throw new Error(
      `container provision --from-checkpoint: checkpoint ${id} is of ${meta.repo.slug ?? meta.repo.name}, which this provision does not run; nothing was changed`,
    );
  return { meta, archive, subject, image: restoredImage(meta.id) };
}

/**
 * Puts the checkpoint's image and volumes on the host behind `target`, before the provision starts
 * the container. `registry` is the login the provision holds for the base image's registry (the
 * image is pulled here, before the provision's own login). Answers whether this run made them: a
 * retry of the same checkpoint finds what the first run made and leaves it, and then there is
 * nothing for `discardRestore` to take back.
 */
export async function restoreCheckpoint(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
  r: CheckpointRestore,
  registry?: Registry | undefined,
): Promise<{ made: boolean }> {
  const verb = "container provision --from-checkpoint";
  deps.log(
    `checkpoint ${r.meta.id} (${r.meta.host}, ${r.meta.createdAt}): the image and the clone and database volumes of ${r.subject.container}, before it starts`,
  );
  const out = readMarks(
    await deps.ssh.run(
      target,
      restoreScript({
        subject: r.subject,
        id: r.meta.id,
        base: r.meta.image,
        archive: r.archive,
        registry,
      }),
      { log: archiveQuiet(deps.log) },
    ),
  );
  if (out.has(MARK.damaged))
    throw new Error(
      `${verb}: checkpoint ${r.meta.id} did not reach host ${spec.id} intact, or holds what a checkpoint does not; nothing was changed. Run it again`,
    );
  const exists = out.value(MARK.exists);
  if (exists !== undefined)
    throw new Error(
      `${verb}: host ${spec.id} already has the ${exists}, and a restore never writes over a container's data; nothing was changed. Purge it there first (\`container purge\`), or restore on a host where it is not`,
    );
  if (out.has(MARK.noBase))
    throw new Error(
      `${verb}: host ${spec.id} does not have the image checkpoint ${r.meta.id} was taken from (${r.meta.image}) and cannot pull it${r.meta.image.startsWith("localhost/") ? ": build it there first (`hq host images`)" : ": a private image needs the pull token of its registry (`image.pull` of the container or the host spec)"}; nothing was changed`,
    );
  if (out.has(MARK.reused)) {
    deps.log(
      `checkpoint ${r.meta.id}: an earlier run already restored it on host ${spec.id}; it is kept as it is`,
    );
    return { made: false };
  }
  if (!out.has(MARK.restored))
    throw new Error(`${verb}: host ${spec.id} did not finish the restore`);
  return { made: true };
}

/**
 * Takes back what `restoreCheckpoint` made, when the provision after it failed: the image and the
 * volumes that carry the checkpoint's label, unless the container was created (then they are the
 * container's, and stay). Answers whether it removed them.
 */
export async function discardRestore(
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
  r: CheckpointRestore,
): Promise<boolean> {
  const out = readMarks(
    await deps.ssh.run(
      target,
      discardScript({ subject: r.subject, id: r.meta.id }),
      { log: archiveQuiet(deps.log) },
    ),
  );
  return !out.has(MARK.kept);
}

/**
 * The checkpoint images the containers named run now, by container: what a provision keeps, so a
 * container started from a checkpoint is not recreated from its repository's image by the next
 * provision of its pod (or of itself), nor reported stale by the unattended sync.
 */
export async function runningCheckpointImages(
  deps: { ssh: SshRunner; log: (line: string) => void },
  target: SshTarget,
  containers: readonly string[],
): Promise<Map<string, string>> {
  const q = shellQuote;
  const out = readMarks(
    await deps.ssh.run(
      target,
      `# the checkpoint images the containers run (a restored container keeps its image)
set -u
found=""
for c in ${containers.map(q).join(" ")}; do
  img=$(docker container inspect -f '{{.Config.Image}}' "$c" 2>/dev/null || true)
  case "$img" in ${RESTORED_IMAGES}*) found="$found $c=$img" ;; esac
done
echo "${MARK.running}$found"
`,
      { log: archiveQuiet(deps.log) },
    ),
  );
  const images = new Map<string, string>();
  for (const pair of (out.value(MARK.running) ?? "").split(" ")) {
    const at = pair.indexOf("=");
    const image = pair.slice(at + 1);
    if (at > 0 && RESTORED_IMAGE.test(image))
      images.set(pair.slice(0, at), image);
  }
  return images;
}
