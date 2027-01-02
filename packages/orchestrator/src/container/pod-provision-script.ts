import { shellQuote } from "../host/converge.ts";
import type { PodPlan } from "../plan/plan.ts";
import { POD_NET_IMAGE } from "../pod/build.ts";
import { POD_NET_SERVICE } from "../pod/names.ts";
import {
  EGRESS_SERVICE,
  type EgressConnectServer,
  egressNetworkName,
  type EgressPlan,
  generateCaScript,
  renderConnectMap,
} from "./egress.ts";
import { lockPreamble, traefikJoinScript } from "./host-scripts.ts";
import type { PodMemberPaths, PodPaths } from "./layout.ts";
import {
  machineEgressScript,
  type ProvisionMachineEgress,
} from "./machine-egress.ts";
import { podComposeCmd } from "./pod-open.ts";
import { podGuard } from "./pod-state.ts";
import { dq, heredoc } from "./script-text.ts";
import { releaseLine } from "./sleep.ts";
import { usernsHelper, usernsOwnCall } from "./userns.ts";

interface PodMemberFiles {
  manifest: string;
  envFile: string;
  composeEnv: string;
  /** Only when `wantsRedisRest(manifest)`: the REST sidecar's `env_file`. */
  redisEnv?: string | undefined;
  /** Only with `services.s3`: the object store sidecars' `env_file`. */
  s3Env?: string | undefined;
  /** Only on a host with `git.tokenEnv`: the token, mounted read-only at GIT_TOKEN_PATH. */
  gitToken?: string | undefined;
  /** `routes/<svc>.yml` — pre-rendered for every member; the switch copies one. */
  routes: string;
}

export interface PodProvisionMember {
  service: string;
  slug: string;
  url: string;
  sha: string;
  container: string;
  /** The member's image as compose renders it (`image.ref ?? image.base`) — the unattended stale-image probe. */
  image: string;
  /** `<svc>-repo-data`, … — this member's own labelled volumes. */
  volumes: string[];
  paths: PodMemberPaths;
  files: PodMemberFiles;
  /** `repos[].pod.isolated`: the member runs in its own network namespace (Traefik then joins the pod's egress network). */
  isolated?: true | undefined;
}

/** What the host gets for the pod's egress proxy. */
export interface PodEgressFiles {
  plan: EgressPlan;
  /** `renderProxyConfig(plan)`. */
  config: string;
  /**
   * name → the real value (never a token): the proxy's `file` sources the
   * PROVISION writes. A connect-capable bearer is never here: `net` writes
   * its file (`factory-pod-connections`).
   */
  secrets: Record<string, string>;
  /** `renderManagementEnvFile(key)`: the proxy's `env_file`. */
  managementEnv: string;
  /** The connect-capable servers (`podEgressConnect`); empty for most pods. */
  connect: EgressConnectServer[];
  /** A person may allow one more address for an hour (`gateway.peopleMayAllow`): `net` keeps those live too. */
  addresses: boolean;
  /** bearer → the host store's value (`NAME__<LOGIN>`), only where the store holds one. */
  fallbacks: Record<string, string>;
}

/** The refusal: a single container under the pod's name is not a pod, it must be torn down (or purged) manually before a pod can be provisioned under this name. */
function singleContainerRefusal(project: string, fleetPath: string): string {
  return `${project} on this host is a single container ($SINGLE_URL) and ${fleetPath} is a pod fleet — nothing was changed; remove that container manually (teardown/purge its old volumes if you don't need them) before provisioning the pod here`;
}

/**
 * The remote provision script for a POD. Under ONE flock (which also
 * creates the lock file `net` bind-mounts, before any compose command):
 *
 *   0. a single container under the pod's name (a record of that kind) REFUSES
 *      before anything is staged, so "nothing was
 *      changed" is literally true (there is no automatic conversion
 *      from a single container to a pod);
 *   1. the new compose is staged first;
 *   2. every file is written to `<file>.tmp` and compared; an EXIT trap
 *      removes every staged file (and the directories a pod adds)
 *      when the script exits non-zero, so a refusal or a failed install
 *      never leaves credential-bearing `.tmp` files beside the live ones;
 *   3. a member whose manifest, env, compose.env, redis.env or s3.env CONTENT
 *      changed is collected for a per-service `--force-recreate --no-deps`
 *      — only when the plain `up` did not already recreate it (compose
 *      hashes `env_file` contents and the image id, so a rotated token or
 *      a moved float recreates on the plain `up`; a second boot would kill
 *      the first mid-clone). A moved sha ALONE changes nothing: the repo
 *      lives on the member's volume and `factory-sync` pulls it, so it is
 *      recorded and never a reason to recreate (that would recreate a
 *      developer's container mid-session on every push to the tracked
 *      branch). Files the containers hold open as bind mounts (the record,
 *      a member's manifest and env) are copied IN PLACE so the mounts
 *      follow; an install that fails is FATAL inside the helper (the
 *      staged copy is kept for the next run);
 *   4. the selection is chosen from the PREVIOUS record (`--entry`, the
 *      record's `selected`, `pod.default`, the first member) and stamped
 *      into the new one; that member's pre-rendered routes become the ONE
 *      loaded Traefik file by atomic rename;
 *   5. `compose pull`, then `compose up -d --remove-orphans` (no `--env-file`),
 *      then `up -d --force-recreate --no-deps <still-unchanged…>` — or,
 *      UNATTENDED (fleet-sync, the cron: nobody consented to a restart),
 *      `compose pull` (images refresh, nothing restarts) then `up -d
 *      --no-recreate --remove-orphans` and NO force-recreate: a member
 *      whose files changed, or whose container (net's too) runs an image
 *      the pull moved past, is reported `pod-stale=<svc>:<reasons>…` for
 *      the developer's own `provision` to apply; a stopped or added member
 *      still starts, a departed one still leaves; when
 *      the record's WORKSPACE set changed (an entry added, a ref or sha
 *      moved), `clone_workspaces` is run through ONE running member
 *      (flocked, ff-only, the 0600 credential file — no member is
 *      recreated for it); the front door re-pointed, `compose ps`, and
 *      `pod-selected=<slug>` for the runner.
 */
export function provisionPodScript(c: {
  paths: PodPaths;
  pod: Pick<PodPlan, "project" | "net">;
  fleetPath: string;
  members: PodProvisionMember[];
  files: { netEnv: string; compose: string; record: string };
  /** The digest of the record the plan was made from; the script stops, touching nothing, when the host's differs under the flock. */
  expect?: { digest: string } | undefined;
  /** Selection candidates, in order of preference; the first member is the last resort. */
  selection: { entry?: string | undefined; default?: string | undefined };
  registries: { host: string; user: string; token: string }[];
  /** The image `net` runs (`image.netImage` of the host spec; default `POD_NET_IMAGE`) — the unattended stale-image probe compares against it. */
  netImage?: string | undefined;
  /**
   * fleet-sync's mode: never recreate a running container (a member's or
   * `net`). Changed files are installed for the next boot, images pulled,
   * and what needs a restart is reported as `pod-stale=` instead.
   */
  unattended?: boolean | undefined;
  /**
   * The pod's egress proxy (`egress.proxy`, egress.ts): its rendered config
   * and the REAL value of each swapped secret. Absent: nothing of it is on
   * the host (an `_egress/` left by an earlier provision is removed).
   */
  egress?: PodEgressFiles | undefined;
  /** The machine's proxy and CA (`provisionMachineEgress`): the host-wide files, written before \`up\`. */
  machine?: ProvisionMachineEgress | undefined;
}): string {
  const { paths, pod, files } = c;
  const project = pod.project;
  const compose = podComposeCmd(paths, project);
  const q = shellQuote;
  const parts: string[] = [
    lockPreamble(paths, "provision"),
    // Everything a pod's containers bind-mount is under the pod's directory, the switch's
    // route directory and the lock file (pod/build.ts `buildPodModel`).
    usernsHelper(paths, {
      tree: [paths.dir],
      entries: [paths.dynamicDir, paths.lock],
    }),
  ];
  // The record this plan was made from must still be the host's.
  if (c.expect) parts.push(podGuard(paths.record, c.expect.digest));

  // What a single container under the pod's name looks like on the host: a single container's record.
  const detectSingle = `if [ -f ${q(paths.record)} ] && [ "$(jq -r '.v' ${q(paths.record)} 2>/dev/null || echo unreadable)" != 2 ]; then
  SINGLE_URL=$(jq -r '.repo.url // ""' ${q(paths.record)} 2>/dev/null || true)
`;
  // 0. the refusal — BEFORE anything is staged, so nothing is changed.
  parts.push(`${detectSingle}  echo "::error::${singleContainerRefusal(dq(project), dq(c.fleetPath))}" >&2
  exit 1
fi
`);

  // Every staged path, known at render time: the EXIT trap removes them all
  // when the script exits non-zero (a refusal, a failed install, `set -e`),
  // and the directories that are a pod adds go with them (rmdir:
  // a live member dir is never empty, so it stays).
  const staged = [
    `${paths.compose}.tmp`,
    `${paths.netEnv}.tmp`,
    `${paths.record}.tmp`,
    `${paths.record}.tmp.sel`,
    ...c.members.flatMap((m) => [
      `${m.paths.envFile}.tmp`,
      `${m.paths.composeEnv}.tmp`,
      ...(m.files.redisEnv !== undefined ? [`${m.paths.redisEnv}.tmp`] : []),
      ...(m.files.s3Env !== undefined ? [`${m.paths.s3Env}.tmp`] : []),
      ...(m.files.gitToken !== undefined ? [`${m.paths.gitToken}.tmp`] : []),
      `${m.paths.manifest}.tmp`,
      `${m.paths.routes}.tmp`,
    ]),
    ...(c.egress
      ? [
          `${paths.egress.config}.tmp`,
          `${paths.egress.managementEnv}.tmp`,
          `${paths.egress.connectMap}.tmp`,
          ...Object.keys(c.egress.secrets).map(
            (n) => `${paths.egress.secret(n)}.tmp`,
          ),
          ...Object.keys(c.egress.fallbacks).map(
            (n) => `${paths.egress.fallback(n)}.tmp`,
          ),
        ]
      : []),
  ];
  parts.push(`unstage() { rm -f ${staged.map(q).join(" ")}; rmdir ${c.members.map((m) => q(m.paths.dir)).join(" ")} ${q(paths.routesDir)} 2>/dev/null || true; }
trap 'rc=$?; [ "$rc" -eq 0 ] || unstage' EXIT
umask 022
mkdir -p ${q(paths.routesDir)} ${c.members.map((m) => q(m.paths.dir)).join(" ")}
`);
  // 1. the new compose, staged first.
  parts.push(heredoc(`${paths.compose}.tmp`, files.compose, "0644"));

  // 2. every other file, staged (`.tmp`).
  parts.push(`umask 077\n`);
  parts.push(heredoc(`${paths.netEnv}.tmp`, files.netEnv, "0600"));
  for (const m of c.members) {
    parts.push(heredoc(`${m.paths.envFile}.tmp`, m.files.envFile, "0600"));
    parts.push(
      heredoc(`${m.paths.composeEnv}.tmp`, m.files.composeEnv, "0600"),
    );
    if (m.files.redisEnv !== undefined)
      parts.push(heredoc(`${m.paths.redisEnv}.tmp`, m.files.redisEnv, "0600"));
    if (m.files.s3Env !== undefined)
      parts.push(heredoc(`${m.paths.s3Env}.tmp`, m.files.s3Env, "0600"));
    if (m.files.gitToken !== undefined)
      parts.push(heredoc(`${m.paths.gitToken}.tmp`, m.files.gitToken, "0600"));
  }
  if (c.egress) {
    // The proxy's directory is 0700 (umask 077); the CA is made once, here,
    // under the flock; each real secret is its own 0400 file, written
    // byte-exact (iron-proxy's `file` source does not trim) and never on argv.
    parts.push(
      `mkdir -p ${q(paths.egress.liveDir)} ${q(paths.egress.secretsDir)} ${q(paths.egress.fallbackDir)}\n`,
    );
    parts.push(generateCaScript(paths.egress, project, q));
    parts.push(heredoc(`${paths.egress.config}.tmp`, c.egress.config, "0400"));
    parts.push(
      heredoc(
        `${paths.egress.managementEnv}.tmp`,
        c.egress.managementEnv,
        "0600",
      ),
    );
    parts.push(
      heredoc(
        `${paths.egress.connectMap}.tmp`,
        renderConnectMap(c.egress.connect, c.egress.addresses),
        "0600",
      ),
    );
    for (const [name, value] of Object.entries(c.egress.secrets))
      parts.push(
        `printf '%s' ${q(value)} > ${q(`${paths.egress.secret(name)}.tmp`)}\nchmod 0400 ${q(`${paths.egress.secret(name)}.tmp`)}\n`,
      );
    // A connect-capable bearer's host-store value is the FALLBACK net uses
    // while nothing is connected; its live file under secrets/ is net's.
    for (const [name, value] of Object.entries(c.egress.fallbacks))
      parts.push(
        `printf '%s' ${q(value)} > ${q(`${paths.egress.fallback(name)}.tmp`)}\nchmod 0400 ${q(`${paths.egress.fallback(name)}.tmp`)}\n`,
      );
  }
  parts.push(`umask 022\n`);
  for (const m of c.members) {
    parts.push(heredoc(`${m.paths.manifest}.tmp`, m.files.manifest, "0644"));
    parts.push(heredoc(`${m.paths.routes}.tmp`, m.files.routes, "0644"));
  }
  parts.push(heredoc(`${paths.record}.tmp`, files.record, "0644"));
  parts.push(machineEgressScript(c.machine));

  // The registry logins.
  for (const r of c.registries) {
    // Token over stdin, never on the command line (readable in `ps`).
    parts.push(
      `printf '%s' ${q(r.token)} | docker login ${q(r.host)} -u ${q(r.user)} --password-stdin >/dev/null\n`,
    );
  }

  // 3. the selection, inside the flock, from the previous record.
  const cands = [
    c.selection.entry ? q(c.selection.entry) : "''",
    '"$PREV_SEL"',
    c.selection.default ? q(c.selection.default) : "''",
    q(c.members[0]?.slug ?? ""),
  ].join(" ");
  parts.push(`PREV_SEL=""; PREV_AT=""
if [ -f ${q(paths.record)} ]; then
  PREV_SEL=$(jq -r '.selected // .repo.slug // ""' ${q(paths.record)} 2>/dev/null || true)
  PREV_AT=$(jq -r '.selectedAt // ""' ${q(paths.record)} 2>/dev/null || true)
fi
SEL=""
for cand in ${cands}; do
  [ -n "$cand" ] || continue
  if jq -e --arg s "$cand" '[.repos[] | select(.kind == "container") | .slug] | index($s) != null' ${q(`${paths.record}.tmp`)} >/dev/null; then SEL="$cand"; break; fi
done
[ -n "$SEL" ] || { echo "::error::pod ${dq(project)}: no container member to select" >&2; exit 1; }
AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ "$SEL" = "$PREV_SEL" ] && [ -n "$PREV_AT" ]; then AT="$PREV_AT"; fi
jq --arg s "$SEL" --arg at "$AT" '(.repos[] | select(.kind == "container" and .slug == $s)) as $m | .selected = $s | .selectedAt = $at | .repo = {url: $m.url, slug: $m.slug, name: $m.name} | .pod.frontDoor.target = $m.sshPort' ${q(`${paths.record}.tmp`)} > ${q(`${paths.record}.tmp.sel`)}
mv -f ${q(`${paths.record}.tmp.sel`)} ${q(`${paths.record}.tmp`)}
SEL_SVC=$(jq -r --arg s "$SEL" '.repos[] | select(.kind == "container" and .slug == $s) | .service' ${q(`${paths.record}.tmp`)})
SEL_PORT=$(jq -r --arg s "$SEL" '.repos[] | select(.kind == "container" and .slug == $s) | .sshPort' ${q(`${paths.record}.tmp`)})
echo "selection: $SEL ($SEL_SVC, ssh :$SEL_PORT; previous '$PREV_SEL')"
`);

  // 4. install (change-gated), collect the changed members.
  parts.push(`# install_mv FILE: rename the staged file over the live one; 0 = an EXISTING file changed.
# A failed rename/copy is FATAL here (an \`exit\` holds where \`set -e\` is off inside && / ||):
# the live file is never left half-written under a running member, the staged copy is kept.
install_mv() {
  if [ -f "$1" ]; then
    if cmp -s "$1.tmp" "$1"; then rm -f "$1.tmp"; return 1; fi
    mv -f "$1.tmp" "$1" || { echo "::error::could not install $1 (staged copy kept at $1.tmp)" >&2; exit 1; }; return 0
  fi
  mv -f "$1.tmp" "$1" || { echo "::error::could not install $1" >&2; exit 1; }; return 1
}
# install_cp FILE: copy the staged file IN PLACE — a file the containers bind-mount keeps its inode.
install_cp() {
  if [ -f "$1" ]; then
    if cmp -s "$1.tmp" "$1"; then rm -f "$1.tmp"; return 1; fi
    { cat "$1.tmp" > "$1" && chmod --reference="$1.tmp" "$1"; } || { echo "::error::could not install $1 in place (staged copy kept at $1.tmp)" >&2; exit 1; }
    rm -f "$1.tmp"; return 0
  fi
  mv -f "$1.tmp" "$1" || { echo "::error::could not install $1" >&2; exit 1; }; return 1
}
# The record's WORKSPACE set (an entry added or removed, a ref or sha moved): the
# clones live on the shared volume, so no member file changes for it — the
# clones are synced through a running member after \`up\` instead.
ws_set() { jq -c '[.repos[]? | select(.kind == "workspace") | {slug, path, fleet}] | sort_by(.slug)' "$1" 2>/dev/null || echo '[]'; }
WS_CHANGED=0
if [ -f ${q(paths.record)} ] && [ "$(ws_set ${q(paths.record)})" != "$(ws_set ${q(`${paths.record}.tmp`)})" ]; then WS_CHANGED=1; echo "workspace set changed: the clones are synced after up"; fi
CHANGED=""; BEFORE=""
`);
  for (const m of c.members) {
    parts.push(`M=0
install_cp ${q(m.paths.manifest)} && M=1
install_cp ${q(m.paths.envFile)} && M=1
install_mv ${q(m.paths.composeEnv)} && M=1
${
  m.files.redisEnv !== undefined
    ? `install_mv ${q(m.paths.redisEnv)} && M=1`
    : `if [ -f ${q(m.paths.redisEnv)} ]; then rm -f ${q(m.paths.redisEnv)}; M=1; fi`
}
${
  m.files.s3Env !== undefined
    ? `install_mv ${q(m.paths.s3Env)} && M=1`
    : `if [ -f ${q(m.paths.s3Env)} ]; then rm -f ${q(m.paths.s3Env)}; M=1; fi`
}
${
  m.files.gitToken !== undefined
    ? `install_mv ${q(m.paths.gitToken)} && M=1`
    : `if [ -f ${q(m.paths.gitToken)} ]; then rm -f ${q(m.paths.gitToken)}; M=1; fi`
}
install_mv ${q(m.paths.routes)} || true
if [ "$M" = 1 ] && ID=$(docker container inspect -f '{{.Id}}' ${q(m.container)} 2>/dev/null); then CHANGED="$CHANGED ${m.service}"; BEFORE="$BEFORE ${m.service}=$ID"; fi
`);
  }
  if (c.egress) {
    const names = Object.keys(c.egress.secrets);
    const bearers = c.egress.connect.map((x) => x.bearer);
    const keep = [...names, ...bearers];
    const fallbacks = Object.keys(c.egress.fallbacks);
    parts.push(`# The egress proxy: a changed config, key or provision-written value recreates it (the proxy
# caches a read value for good). A connect-capable bearer's file is net's (factory-pod-connections,
# a reload — never a restart) and is kept here.
E=0
install_mv ${q(paths.egress.config)} && E=1
# What the proxy reads is a copy, in a folder of its own. Where a person may allow addresses it is net's
# (factory-pod-connections adds them): only a changed config starts it again.
if ${c.egress.addresses ? `[ "$E" = 1 ] || [ ! -f ${q(paths.egress.live)} ]` : `! cmp -s ${q(paths.egress.config)} ${q(paths.egress.live)}`}; then
  cp -p ${q(paths.egress.config)} ${q(`${paths.egress.live}.tmp`)} && mv -f ${q(`${paths.egress.live}.tmp`)} ${q(paths.egress.live)}
  E=1
fi
install_mv ${q(paths.egress.managementEnv)} && E=1
${names.map((n) => `install_mv ${q(paths.egress.secret(n))} && E=1`).join("\n")}
for f in ${q(paths.egress.secretsDir)}/*; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in ${keep.length ? `${keep.map(q).join("|")}) ;;` : ""} *) rm -f "$f"; E=1;; esac
done
install_mv ${q(paths.egress.connectMap)} || true
${fallbacks.map((n) => `install_mv ${q(paths.egress.fallback(n))} || true`).join("\n")}
for f in ${q(paths.egress.fallbackDir)}/*; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in ${fallbacks.length ? `${fallbacks.map(q).join("|")}) ;;` : ""} *) rm -f "$f";; esac
done
if [ "$E" = 1 ] && ID=$(docker container inspect -f '{{.Id}}' ${q(`${project}-${EGRESS_SERVICE}-1`)} 2>/dev/null); then CHANGED="$CHANGED ${EGRESS_SERVICE}"; BEFORE="$BEFORE ${EGRESS_SERVICE}=$ID"; fi
`);
  }
  parts.push(`# The selected member's pre-rendered routes are the ONE loaded file: atomic rename in the
# watched directory. Installed BEFORE the record: the record's \`selected\` is the commit
# point of a selection, so a provision that dies between the two leaves the apex a step ahead of
# the record, which the \`net\` container puts back, at its next boot, to what
# the record says, instead of a record naming a member whose routes were never loaded.
cp ${q(paths.routesDir)}/"$SEL_SVC".yml ${q(paths.routesTmp)} && mv -f ${q(paths.routesTmp)} ${q(paths.routes)}
install_cp ${q(paths.record)} || true
# The compose file itself (a mount, a sidecar, an image ref): a change here is
# what a developer's up applies to EVERY member — and what the unattended run
# must report rather than apply (a sibling mount is a compose-only change).
COMPOSE_CHANGED=0
install_mv ${q(paths.compose)} && COMPOSE_CHANGED=1 || true
install_mv ${q(paths.netEnv)} || true
`);
  // The workspace clones AND the shared root's tool-server file (an added or
  // removed entry refreshes both without a reboot).
  // Every file the containers mount is in place: they get it before anything starts.
  parts.push(usernsOwnCall(paths));
  const wsExec = `FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root`;
  if (c.unattended) {
    // The cron's mode: a developer consented to no
    // restart. Images are pulled (a pull restarts nothing), a stopped or
    // added member starts, a departed one leaves; a member whose files
    // changed, or any container running an image the pull moved past, is
    // REPORTED — its developer's own `provision` recreates it.
    const services = [
      {
        service: POD_NET_SERVICE,
        container: pod.net,
        image: c.netImage ?? POD_NET_IMAGE,
      },
      ...(c.egress
        ? [
            {
              service: EGRESS_SERVICE,
              container: `${project}-${EGRESS_SERVICE}-1`,
              image: c.egress.plan.image,
            },
          ]
        : []),
      ...c.members.map((m) => ({
        service: m.service,
        container: m.container,
        image: m.image,
      })),
    ];
    parts.push(`# UNATTENDED: images refreshed (nothing restarts), then up WITHOUT recreating any running container —
# net first (members wait for it healthy), a stopped or added member starts; --remove-orphans drops a departed member's container (volumes stay).
${compose} pull --quiet || echo "::warning::image pull failed — the running images stand; the next run retries"
${releaseLine(paths, project)}${compose} up -d --no-recreate --remove-orphans
# What a developer's provision would restart: a member whose files changed (its container id
# unchanged, so the plain up left it), and any container whose image the pull moved past.
STALE=""
stale_add() { case " $STALE " in *" $1:"*) STALE=$(printf '%s' "$STALE" | sed "s/ $1:[^ ]*/&,$2/");; *) STALE="$STALE $1:$2";; esac; }
for s in $CHANGED; do
  id=$(docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 2>/dev/null || true)
  case " $BEFORE " in *" $s=$id "*) stale_add "$s" files;; esac
done
# A changed compose file is every running container's business (a mount or a
# sidecar changes what a recreate would give it).
if [ "$COMPOSE_CHANGED" = 1 ]; then
  for s in ${services.map((x) => q(x.service)).join(" ")}; do
    docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 >/dev/null 2>&1 && stale_add "$s" compose
  done
fi
image_moved() { have=$(docker container inspect -f '{{.Image}}' "$1" 2>/dev/null) || return 1; want=$(docker image inspect -f '{{.Id}}' "$2" 2>/dev/null) || return 1; [ "$have" != "$want" ]; }
${services
  .map(
    (x) =>
      `image_moved ${q(x.container)} ${q(x.image)} && stale_add ${q(x.service)} image`,
  )
  .join("\n")}
if [ -n "$STALE" ]; then
  echo "stale (not restarted — the developer's provision applies it):$STALE"
  echo "pod-stale=$(printf '%s' "$STALE" | sed 's/^ //')"
fi
`);
  } else {
    parts.push(`# net first (members wait for it healthy), every member; --remove-orphans drops a departed member's container (volumes stay).
${compose} pull --quiet
${releaseLine(paths, project)}${compose} up -d --remove-orphans
# The image this pull replaced is dangling now; it stays on the root disk
# otherwise (a full disk breaks the host's gateway).
docker image prune -f >/dev/null 2>&1 || true
# Members whose files changed are recreated alone — unless the plain up already did
# (compose hashes env_file contents and the image id: a new container id means one boot,
# not two). --no-deps keeps net — and every other member's namespace — as it is.
STILL=""
for s in $CHANGED; do
  id=$(docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 2>/dev/null || true)
  case " $BEFORE " in *" $s=$id "*) STILL="$STILL $s";; esac
done
if [ -n "$STILL" ]; then
  echo "recreating changed member(s):$STILL"
  ${compose} up -d --force-recreate --no-deps $STILL
fi
`);
  }
  parts.push(
    traefikJoinScript(
      project,
      // An isolated member answers on the pod's egress network (its own
      // namespace's only network), so Traefik is its one other endpoint there.
      c.members.some((m) => m.isolated) ? [egressNetworkName(project)] : [],
    ),
  );
  if (!c.egress)
    // The proxy is off: its CA key and secrets are not left on the host (the
    // up above removed the container as an orphan).
    parts.push(`rm -rf ${q(paths.egress.dir)}\n`);
  else if (c.egress.connect.length || c.egress.addresses) {
    // The connected values: ONE code path, net's own (the loop it runs for
    // the life of the pod does the same thing on every change). It reads the
    // developer's connections with the pod's broker capability, writes each
    // bearer's file (the connection, else the fallback, else none) and asks
    // the proxy to reload when a file changed. No value crosses this script.
    // A net that cannot run it (an image from before it existed, a stopped
    // container): the host fills a MISSING file from the fallback, which the
    // proxy reads within its 5 s failure_ttl — nothing else.
    const fills = c.egress.connect
      .map(
        ({ bearer }) =>
          `  if [ ! -e ${q(paths.egress.secret(bearer))} ] && [ -s ${q(paths.egress.fallback(bearer))} ]; then cp ${q(paths.egress.fallback(bearer))} ${q(`${paths.egress.secret(bearer)}.tmp`)} && chmod 0400 ${q(`${paths.egress.secret(bearer)}.tmp`)} && mv -f ${q(`${paths.egress.secret(bearer)}.tmp`)} ${q(paths.egress.secret(bearer))} && echo "connections: ${dq(bearer)} fallback (filled by the host)"; fi`,
      )
      .join("\n");
    parts.push(`# Connected values (agents.http[].connect): net applies them; the proxy reloads, nothing restarts.
CONN_RC=0
docker exec ${q(pod.net)} factory-pod-connections --once || CONN_RC=$?
case "$CONN_RC" in
  0) ;;
  1) echo "::warning::connections: the gateway could not be read; the host store's value stands where nothing was connected (net keeps retrying)" ;;
  3) echo "::warning::connections: the egress proxy did not take the reload; a connect still lands within 5s, a disconnect waits for the next reload" ;;
  *) echo "::warning::connections: ${dq(pod.net)} could not run factory-pod-connections (exit $CONN_RC); the host store's value is filled in where none is on the host"
${fills}
${usernsOwnCall(paths) ? "     userns_own\n" : ""}     ;;
esac
`);
  }
  parts.push(`# A changed workspace set: clone_workspaces (flocked, ff-only, the member's 0600 credential
# file — the token never in argv) through ONE running member; every member sees the volume.
if [ "$WS_CHANGED" = 1 ]; then
  WS_DONE=0
  for c in ${c.members.map((m) => q(m.container)).join(" ")}; do
    [ "$(docker container inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || continue
    if docker exec "$c" bash -c ${q(wsExec)}; then WS_DONE=1; echo "workspaces: synced through $c"; break; fi
  done
  [ "$WS_DONE" = 1 ] || echo "::warning::workspaces: no running member could sync the clones — the next member start or sync does"
fi
docker exec ${q(pod.net)} factory-pod-front "$SEL_PORT" >/dev/null 2>&1 || echo "::warning::front door: factory-pod-front $SEL_PORT in ${dq(pod.net)} failed — verify decides"
${compose} ps
echo "pod-selected=$SEL"
`);
  return parts.join("");
}
