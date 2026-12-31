#!/usr/bin/env bash
# The GENERIC orchestrator container entrypoint.
#
# Nothing here knows a repo name, a port
# number, an env var the app reads, or a hook it should run. All of that comes
# from two things the CONTAINER ENGINE hands the container:
#
#   FACTORY_MANIFEST   path of the RESOLVED manifest (factory.yml parsed by
#                      packages/orchestrator/src/schema/factory.ts, defaults filled,
#                      and the two templated strings this script consumes --
#                      coordination.actorLabel, access.tailscale.hostname --
#                      already RENDERED for this user). the exact subset read is
#                      pinned by packages/orchestrator/test/
#                      entrypoint.golden.test.ts pins it against examples/.
#   FACTORY_ENV_FILE   path of the env file the engine resolved (static ∪
#                      templated ∪ secrets ∪ computed ∪ resource exports),
#                      mounted 0600. It is COPIED into `repo.path/env.file`
#                      with this container's own additions (Postgres URLs,
#                      GATEWAY_*) appended, because every hook and every tmux
#                      window is launched through `sudo -u <repo.user>`, and
#                      sudo sanitises the environment: only what the env
#                      FILE holds reaches a process (a hook that
#                      lacks a variable aborts the boot with a 502).
#
# plus the RESERVED identity variables (schema RESERVED_ENV): FACTORY_USER,
# FACTORY_REPO, FACTORY_HOSTNAME, FACTORY_ZONE, GITHUB_USERNAME,
# SSHID_USERNAME, TAILSCALE_AUTH_KEY, FACTORY_BROKER_URL,
# FACTORY_BROKER_SUBJECT, FACTORY_BROKER_SECRET, FACTORY_BROKER_EXPIRY,
# FACTORY_BROKER_ACCESS_ID, FACTORY_BROKER_ACCESS_SECRET, GIT_USER_NAME,
# GIT_USER_EMAIL, REPO_URL. GATEWAY_WORKSPACE / GATEWAY_ROOT are reserved
# too, but they are SET here, never read.
#
# Two failure classes, deliberately different:
#   FATAL    a container that cannot do its job: no manifest, no clone, a
#            local Postgres that will not start (see start_local_postgres),
#            a fatal hook. The refusal is one line in a provisioning log.
#   WARNING  a convenience that did not come up: Tailscale without a key,
#            coordination, inner Docker, a non-fatal hook. The container
#            is a working dev container without it.
#
# POD ROLES. The same image boots in three shapes, chosen by
# FACTORY_POD_ROLE:
#   ""     a standalone container: main() below, exactly as without a pod.
#   repo   a MEMBER of a developer pod: main() too, but the tailnet device is
#          the pod's (no tailscaled here), sshd listens on FACTORY_SSH_PORT
#          with the pod's shared host keys, the workspace repos of the pod
#          file are cloned under /workspace, and a watchdog ends the
#          container when the shared network namespace goes away.
#   net    the pod's PAUSE container: main_net() -- the one tailnet device,
#          the shared host keys, the :22 front door (factory-pod-front) and
#          the in-host select loop (factory-pod-select). It never exits on
#          its own: the members' network namespace IS this container's.
# FACTORY_POD_FILE is the pod record (container.json v2, read-only);
# FACTORY_SSH_PORT the member's sshd port.
#
# SOURCEABLE: with FACTORY_ENTRYPOINT_SOURCED set, the file defines its
# functions and returns before `main`, so the pure parts (manifest reads,
# the tailscale argument list, the env-file renderer, hook parsing) run
# under jest with a fixture and no container.
[ -z "${BASH_VERSION:-}" ] && exec bash "$0" "$@"
set -euo pipefail

TAG="[factory]"
log()   { echo "$TAG $*"; }
warn()  { echo "$TAG WARNING: $*" >&2; }
err()   { echo "$TAG ERROR: $*" >&2; }
fatal() { echo "$TAG FATAL: $*" >&2; exit 1; }

# Where the image puts things. Overridable for tests only.
FACTORY_ROOT="${FACTORY_ROOT:-/opt/factory}"
FACTORY_STATE_DIR="${FACTORY_STATE_DIR:-/etc/factory}"
# The bootstrap markers. `booted`: the entrypoint's synchronous boot (the
# clone, the hooks, factory-start) FINISHED, whatever factory-start said.
# `healthy`: it finished AND factory-start succeeded, every Procfile window is
# up. `bootstrap.ready` is the marker an engine that predates the split waits
# for: it means `booted`, so such an engine against this image behaves as it
# always did. Written healthy, booted,
# bootstrap.ready in that order (a reader that sees one sees the earlier ones),
# each once per boot, removed first thing on the next.
FACTORY_BOOTSTRAP_DIR="${FACTORY_BOOTSTRAP_DIR:-/run/factory}"
FACTORY_BOOTSTRAP_READY="$FACTORY_BOOTSTRAP_DIR/bootstrap.ready"
FACTORY_BOOTSTRAP_BOOTED="$FACTORY_BOOTSTRAP_DIR/booted"
FACTORY_BOOTSTRAP_HEALTHY="$FACTORY_BOOTSTRAP_DIR/healthy"
# The hook report (`run_hooks`): one line per hook run this boot,
# `<list>\t<name>\t<ok|failed>\t<exit>`, plus the last lines of a FAILED
# hook's output under $FACTORY_HOOKS_DIR — what `orchestrator container provision`
# reads back after the bootstrap marker, so a non-fatal hook that failed is a
# warning on the run's card instead of a line in `docker logs` nobody reads.
FACTORY_HOOKS_REPORT="/run/factory/hooks.tsv"
FACTORY_HOOKS_DIR="/run/factory/hooks"
FACTORY_HOOK_LOG_LINES=40
# Written after factory-start's synchronous boot pass (main(), role repo
# only). `factory-start || warn` never failed the boot, so its outcome was
# invisible past this container's own tty; container/verify.ts's per-member
# health probe reads this as the detail source when a member's app never
# answers -- "ok"/"failed" plus factory-start's own output (which windows it
# started or relaunched), so a health-probe timeout can name the cause
# instead of just the duration.
FACTORY_START_STATUS="/run/factory/factory-start.status"
TAILSCALE_STATE_DIR="${TAILSCALE_STATE_DIR:-/var/lib/tailscale}"
TAILSCALE_RUN_DIR="${TAILSCALE_RUN_DIR:-/var/run/tailscale}"
# The pod: the state volume (host keys, select results; net
# writes, members read), the requests volume (a member's select request;
# net reads), the workspace clones, and the interface a member's watchdog
# looks for.
FACTORY_POD_STATE_DIR="${FACTORY_POD_STATE_DIR:-/opt/factory/pod/state}"
FACTORY_POD_REQUESTS_DIR="${FACTORY_POD_REQUESTS_DIR:-/opt/factory/pod/requests}"
FACTORY_WORKSPACES_DIR="${FACTORY_WORKSPACES_DIR:-/workspace}"
FACTORY_POD_NS_PROBE="${FACTORY_POD_NS_PROBE:-/sys/class/net/eth0}"
# The Postgres major the image ships. Dockerfile sets it; the schema's
# FACTORY_BASE_POSTGRES_MAJOR must agree (entrypoint.golden.test.ts pins both).
FACTORY_PG_MAJOR="${FACTORY_PG_MAJOR:-15}"
# The container-local cluster's role. One fixed name: the cluster is
# per-container and disposable, and the URL is written into the env file by
# this script, so nothing else needs to know it.
FACTORY_PG_ROLE="${FACTORY_PG_ROLE:-factory}"
FACTORY_PG_PASSWORD="${FACTORY_PG_PASSWORD:-factory}"

# ── manifest reads ───────────────────────────────────────────────────────────
# `mf EXPR` prints a REQUIRED scalar from the resolved manifest and is fatal
# when the key is absent; `mf_opt` prints "" for null/absent. Every read in
# this file goes through these, so the subset the entrypoint depends on is
# greppable (`grep -o "mf[_opt]* '[^']*'"`).
#
# NOT `jq -e`: its exit status is 1 for a value of `false` as well as `null`,
# and under `set -e` that turned every manifest with the DEFAULT `features:`
# (`innerDocker: false`, `mosh: false`) into a boot abort at the first boolean
# read. Absence is detected on the printed value instead.
mf() {
  local v
  v="$(jq -r "$1" "$FACTORY_MANIFEST" 2>/dev/null)" || fatal "manifest read failed for $1"
  [ "$v" != "null" ] || fatal "manifest key $1 is missing from $FACTORY_MANIFEST (the engine resolves defaults before the container sees it)"
  printf '%s\n' "$v"
}
mf_opt() { jq -r "$1 // empty" "$FACTORY_MANIFEST"; }
mf_has() { jq -e "$1 != null" "$FACTORY_MANIFEST" >/dev/null 2>&1; }

# The POD RECORD (container.json v2, the engine's `podRecord()`,
# mounted read-only as FACTORY_POD_FILE) is the second file this script
# reads, through the same two shapes: `pf` required, `pf_opt` optional.
pf() {
  local v
  v="$(jq -r "$1" "$CFG_POD_FILE" 2>/dev/null)" || fatal "pod record read failed for $1"
  [ "$v" != "null" ] || fatal "pod record key $1 is missing from $CFG_POD_FILE (the engine writes the whole record before a pod starts)"
  printf '%s\n' "$v"
}
pf_opt() { jq -r "$1 // empty" "$CFG_POD_FILE"; }

# A templated value that reached the container UNRENDERED is an engine bug,
# and the failure it would otherwise produce -- a Tailscale device literally
# named `dev-{user}`, which the engine's exact-match purge could never remove -- is
# worse than refusing here.
assert_rendered() {
  case "$2" in
    *'{'*'}'*) fatal "$1 is '$2': an unrendered template reached the container; the engine must render it" ;;
  esac
}

# factory_read_config -- resolves everything main() needs from the manifest
# and the reserved env into FACTORY_* shell variables. Pure: reads files and
# env, writes variables, touches nothing. `factory_dump_config` prints them
# as KEY=value for the contract test.
factory_read_config() {
  [ -n "${FACTORY_MANIFEST:-}" ] || fatal "FACTORY_MANIFEST is unset; the container engine mounts the resolved manifest and names it here"
  [ -r "$FACTORY_MANIFEST" ] || fatal "FACTORY_MANIFEST=$FACTORY_MANIFEST is not readable"
  jq -e '.version == 1' "$FACTORY_MANIFEST" >/dev/null 2>&1 || fatal "$FACTORY_MANIFEST is not a version-1 resolved manifest"

  CFG_USER="${FACTORY_USER:-${GITHUB_USERNAME:-}}"
  [ -n "$CFG_USER" ] || fatal "FACTORY_USER (or GITHUB_USERNAME) is unset; the engine sets it to the login that authorised the provision"
  CFG_HOSTNAME="${FACTORY_HOSTNAME:-}"

  # The pod role. `net` never reaches this function (main_net
  # reads the pod file instead); a member carries the pod file and its port.
  CFG_POD_ROLE="${FACTORY_POD_ROLE:-}"
  case "$CFG_POD_ROLE" in
    ""|repo) ;;
    net) fatal "FACTORY_POD_ROLE=net reached main(); the dispatch at the bottom of this file routes it to main_net" ;;
    *) fatal "FACTORY_POD_ROLE is '$CFG_POD_ROLE'; the engine sets net, repo or nothing" ;;
  esac
  CFG_POD_FILE="${FACTORY_POD_FILE:-}"
  CFG_SSH_PORT="${FACTORY_SSH_PORT:-}"
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    [ -n "$CFG_POD_FILE" ] || fatal "FACTORY_POD_ROLE=repo but FACTORY_POD_FILE is unset; the engine mounts the pod record and names it here"
    [ -r "$CFG_POD_FILE" ] || fatal "FACTORY_POD_FILE=$CFG_POD_FILE is not readable"
    case "$CFG_SSH_PORT" in
      "") fatal "FACTORY_POD_ROLE=repo but FACTORY_SSH_PORT is unset; every pod member listens on its own port" ;;
      *[!0-9]*) fatal "FACTORY_SSH_PORT is '$CFG_SSH_PORT', not a port number" ;;
    esac
  fi

  CFG_REPO_DIR="$(mf '.repo.path')"
  CFG_REPO_USER="$(mf '.repo.user')"
  CFG_REPO_BRANCH="$(mf '.repo.defaultBranch')"
  # REPO_URL (engine: the calling repository) wins over the manifest's own
  # `repo.url`, which is the offline default.
  CFG_REPO_URL="${REPO_URL:-$(mf_opt '.repo.url')}"

  CFG_ENV_FILE="$(mf '.env.file')"
  case "$CFG_ENV_FILE" in
    /*) CFG_ENV_PATH="$CFG_ENV_FILE" ;;
    *)  CFG_ENV_PATH="$CFG_REPO_DIR/$CFG_ENV_FILE" ;;
  esac

  CFG_SSH_KEYSOURCE="$(mf '.access.ssh.keySource')"
  CFG_SSHID_USER="${SSHID_USERNAME:-$(mf_opt ".access.ssh.users[\"$CFG_USER\"].sshid")}"
  [ -n "$CFG_SSHID_USER" ] || CFG_SSHID_USER="$CFG_USER"

  # Tailscale device name: the rendered template when the manifest has one,
  # else the first label of the container's hostname (plan.ts does the same),
  # matching `dev-<user>` when hostnames.default is dev-{user}.{zone}.
  CFG_TS_HOSTNAME="$(mf_opt '.access.tailscale.hostname')"
  if [ -z "$CFG_TS_HOSTNAME" ] && [ -n "$CFG_HOSTNAME" ]; then CFG_TS_HOSTNAME="${CFG_HOSTNAME%%.*}"; fi
  # A pod member has no device of its own: the name it prints is the pod's.
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    CFG_TS_HOSTNAME="$(pf_opt '.pod.tailscaleHostname')"
  fi
  [ -z "$CFG_TS_HOSTNAME" ] || assert_rendered "access.tailscale.hostname" "$CFG_TS_HOSTNAME"

  CFG_POSTGRES=no
  CFG_PG_DATABASES=""
  CFG_PG_PORT=5432
  if mf_has '.services.postgres'; then
    CFG_POSTGRES=yes
    CFG_PG_DATABASES="$(mf '.services.postgres.databases | join(" ")')"
    # A pod's members share one network namespace: each member's own cluster listens on its own port.
    CFG_PG_PORT="$(mf '.services.postgres.port // 5432')"
  fi
  CFG_PROCFILE="$(mf '.services.procfile')"
  CFG_TMUX_SESSION="$(mf '.services.tmuxSession')"

  CFG_INNER_DOCKER="$(mf '.features.innerDocker')"
  CFG_MOSH="$(mf '.features.mosh')"

  CFG_COORDINATION=no
  if mf_has '.coordination'; then
    CFG_COORDINATION=yes
    # The space IS the repository that holds the lanes: its lowercased member
    # name. A pod coordinates in ONE workspace, named for the fleet's coordination
    # repository (pod.default, else the first), and its record says which (`.coordination`: the space and the
    # checkout under /workspace) -- the same for every member, so no member
    # coordinates in its own repository by accident. Without that block (a
    # single container, a fleet flagging nothing) the manifest's space is the
    # member's own repository and its own checkout is the coordination repo; a
    # manifest that names no space names the same thing by the checkout.
    CFG_COORD_SPACE=""
    CFG_COORD_REPO=""
    if [ "$CFG_POD_ROLE" = "repo" ]; then
      CFG_COORD_SPACE="$(pf_opt '.coordination.space')"
      CFG_COORD_REPO="$(pf_opt '.coordination.path')"
    fi
    [ -n "$CFG_COORD_SPACE" ] || CFG_COORD_SPACE="$(mf '.coordination.space')"
    [ -n "$CFG_COORD_SPACE" ] || CFG_COORD_SPACE="$(basename "$CFG_REPO_DIR" | tr 'A-Z' 'a-z')"
    [ -n "$CFG_COORD_REPO" ] || CFG_COORD_REPO="$CFG_REPO_DIR"
    CFG_COORD_ACTOR_LABEL="$(mf '.coordination.actorLabel')"
    assert_rendered "coordination.actorLabel" "$CFG_COORD_ACTOR_LABEL"
  fi

  CFG_SYNC_BRANCH="$(mf_opt '.sync.branch')"
  [ -n "$CFG_SYNC_BRANCH" ] || CFG_SYNC_BRANCH="$CFG_REPO_BRANCH"
  CFG_AUTO_SYNC_SECONDS="$(mf '.sync.autoSyncSeconds')"
}

factory_dump_config() {
  local v
  for v in CFG_USER CFG_HOSTNAME CFG_REPO_DIR CFG_REPO_USER CFG_REPO_BRANCH CFG_REPO_URL \
           CFG_ENV_FILE CFG_ENV_PATH CFG_SSH_KEYSOURCE CFG_SSHID_USER CFG_TS_HOSTNAME \
           CFG_POSTGRES CFG_PG_DATABASES CFG_PROCFILE CFG_TMUX_SESSION CFG_INNER_DOCKER CFG_MOSH \
           CFG_COORDINATION CFG_COORD_SPACE CFG_COORD_REPO CFG_COORD_ACTOR_LABEL \
           CFG_SYNC_BRANCH CFG_AUTO_SYNC_SECONDS CFG_POD_ROLE CFG_POD_FILE CFG_SSH_PORT; do
    printf '%s=%s\n' "$v" "${!v:-}"
  done
}

# ── tailscale ────────────────────────────────────────────────────────────────
# The argument list is a function so a golden test can pin the two flags that
# are NOT defaults and NOT obvious:
#   --accept-dns=false          the container keeps Docker's resolver; MagicDNS
#                               rewriting /etc/resolv.conf inside a container
#                               breaks every in-container hostname lookup.
#   --stateful-filtering=false  tailscaled's stateful filter drops the replies
#                               to connections the container itself initiated
#                               over the tailnet when running without its own
#                               netfilter state, which breaks mosh and ssh back to the box.
# There is NO --accept-routes: a pod has no
# use for a subnet another node advertises, and an accepted route is a way to a
# destination outside the two tailnet ranges the egress chain names.
#
# The auth key is NEVER an argument (`ps` and /proc/<pid>/cmdline show argv to
# every process of the container): it is `--auth-key=file:/dev/stdin`, and
# factory_tailscale_up pipes it in from the environment through a shell
# builtin.
factory_tailscale_up_args() {
  printf '%s\n' "--auth-key=file:/dev/stdin" "--hostname=$1" "--accept-dns=false" "--stateful-filtering=false"
}

# factory_tailscale_up <device-name> -- `tailscale up` with the pinned flags and
# the key on stdin.
factory_tailscale_up() {
  local -a args
  mapfile -t args < <(factory_tailscale_up_args "$1")
  printf '%s' "${TAILSCALE_AUTH_KEY:-}" | tailscale up "${args[@]}"
}

start_tailscaled_process() {
  mkdir -p "$TAILSCALE_STATE_DIR" "$TAILSCALE_RUN_DIR"
  rm -f "$TAILSCALE_RUN_DIR/tailscaled.sock"
  ${FACTORY_INFRA_PREFIX[@]+"${FACTORY_INFRA_PREFIX[@]}"} tailscaled \
    --socket="$TAILSCALE_RUN_DIR/tailscaled.sock" \
    --state="$TAILSCALE_STATE_DIR/tailscaled.state" &
  TAILSCALED_PID=$!
  local ready=0 _
  for _ in $(seq 1 15); do
    if ! kill -0 "$TAILSCALED_PID" 2>/dev/null; then
      # Not fatal HERE: the watchdog and the pod's `net` retry; main's
      # start_tailscale turns the failure into its fatal.
      warn "tailscaled exited before its local control socket became ready"
      return 1
    fi
    if [ -S "$TAILSCALE_RUN_DIR/tailscaled.sock" ]; then
      ready=1
      break
    fi
    sleep 1
  done
  if [ "$ready" != 1 ]; then
    warn "tailscaled did not become ready within 15s"
    return 1
  fi
}

stop_tailscaled_process() {
  if [ -n "${TAILSCALED_PID:-}" ]; then
    kill "$TAILSCALED_PID" 2>/dev/null || true
    wait "$TAILSCALED_PID" 2>/dev/null || true
  fi
  TAILSCALED_PID=""
}

# tailscale_join -- `tailscale up` with the pinned flags, then wait until the
# control plane sees the device online. FATAL on every failure: a container
# that was handed a key and cannot join is not reachable.
tailscale_join() {
  [ -n "$CFG_TS_HOSTNAME" ] || fatal "TAILSCALE_AUTH_KEY is set but no device name could be derived (no access.tailscale.hostname and no FACTORY_HOSTNAME)"
  local joined=0
  for _ in $(seq 1 15); do
    if factory_tailscale_up "$CFG_TS_HOSTNAME"; then
      joined=1
      break
    fi
    if ! kill -0 "$TAILSCALED_PID" 2>/dev/null; then
      fatal "tailscaled exited while joining the tailnet"
    fi
    sleep 1
  done
  [ "$joined" = 1 ] || fatal "tailscale up did not complete within 15s"
  for _ in $(seq 1 30); do
    if ! kill -0 "$TAILSCALED_PID" 2>/dev/null; then
      fatal "tailscaled exited after joining the tailnet"
    fi
    if tailscale status --json 2>/dev/null | jq -e '.Self.Online == true' >/dev/null 2>&1; then
      log "joined Tailscale as $CFG_TS_HOSTNAME"
      return 0
    fi
    sleep 1
  done
  fatal "Tailscale joined locally as $CFG_TS_HOSTNAME but did not become online in the control plane within 30s"
}

# start_tailscale -- the standalone container's join (main). A pod MEMBER
# has no device: the tailnet device is the pod's `net` container, whose
# network namespace this container shares, so every port a member opens is
# already reachable under the pod's name.
start_tailscale() {
  if [ "${CFG_POD_ROLE:-}" = "repo" ]; then
    log "pod member: the tailnet device is the pod's (${CFG_TS_HOSTNAME:-net}); no tailscaled in this container"
    return 0
  fi
  start_tailscaled_process ||
    fatal "tailscaled did not become ready within 15s"
  if [ -z "${TAILSCALE_AUTH_KEY:-}" ]; then
    warn "TAILSCALE_AUTH_KEY not set; Tailscale not configured (no ssh to this container over the tailnet)"
    return 0
  fi
  tailscale_join
}

# start_tailscale_net -- the pod's join (main_net): the SAME two steps, but
# WARN-ONLY. `net` is the pause container every member's network namespace
# lives in; a `fatal` here would stop every member with it, so the join
# runs in a subshell where its `fatal` ends only the subshell, and the
# watchdog (supervise_tailscale) keeps retrying with the persisted state.
# No auth key is the NORMAL case for net: the engine mints one only when the
# device is not online, and applies it with `tailscale up` from outside.
start_tailscale_net() {
  if ! start_tailscaled_process; then
    warn "tailscaled did not become ready; the pod is up without its tailnet device until the watchdog restarts it"
    return 0
  fi
  if [ -z "${TAILSCALE_AUTH_KEY:-}" ]; then
    log "no TAILSCALE_AUTH_KEY: using the persisted tailnet state for $CFG_TS_HOSTNAME (the engine mints a key only when the device is not online)"
    return 0
  fi
  if ! ( tailscale_join ); then
    warn "tailnet join as $CFG_TS_HOSTNAME failed; the pod is up, the watchdog keeps retrying"
  fi
  return 0
}

supervise_tailscale() {
  local failures=0 cooldown=0 status backend online ip
  while sleep 15; do
    if ! kill -0 "${TAILSCALED_PID:-}" 2>/dev/null; then
      warn "tailscaled exited; restarting the persisted Tailscale daemon"
      if start_tailscaled_process; then
        failures=0
        cooldown=0
      else
        sleep 5
      fi
      continue
    fi
    if [ "$cooldown" -gt 0 ]; then
      cooldown=$((cooldown - 15))
      continue
    fi
    status="$(tailscale status --json 2>/dev/null || echo '{}')"
    backend="$(printf '%s' "$status" | jq -r '.BackendState // "unknown"' 2>/dev/null || echo unknown)"
    online="$(printf '%s' "$status" | jq -r '.Self.Online // false' 2>/dev/null || echo false)"
    ip="$(printf '%s' "$status" | jq -r '.TailscaleIPs[0] // ""' 2>/dev/null || true)"
    # Self.Online can be briefly false while the daemon reconnects. Keep the
    # persisted daemon through a few checks, but do not treat a permanently
    # offline control-plane session as healthy just because it still has its
    # last IP. The API-visible symptom is exactly that state.
    if [ "$backend" = "Running" ] && [ -n "$ip" ] && [ "$online" = "true" ]; then
      failures=0
      continue
    fi
    # No key and not logged in is the NORMAL state of a fresh pod's net (the
    # engine joins it from outside, `tailscale up --auth-key=file:/dev/stdin` over docker
    # exec, after its probe): nothing to restart, nothing to re-apply. A
    # restart here would race that join; a keyless `up` would block on a
    # login URL and stop supervising crashes.
    if [ -z "${TAILSCALE_AUTH_KEY:-}" ] && { [ "$backend" = "NeedsLogin" ] || [ "$backend" = "NoState" ]; }; then
      failures=0
      continue
    fi
    failures=$((failures + 1))
    [ "$failures" -ge 3 ] || continue
    warn "Tailscale daemon is unhealthy (backend $backend, online $online, IP ${ip:-none}); restarting the persisted daemon"
    stop_tailscaled_process
    if ! start_tailscaled_process; then
      warn "Tailscale daemon restart failed; the next watchdog cycle will retry"
      failures=0
      cooldown=15
      continue
    fi
    # --timeout: the persisted-state reconnect returns as soon as the node is
    # Running; a node that needs a login fails within 30s instead of blocking
    # this loop on a login URL forever.
    if ! tailscale up \
      --timeout=30s \
      --hostname="$CFG_TS_HOSTNAME" \
      --accept-dns=false \
      --stateful-filtering=false >/dev/null 2>&1; then
      if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
        factory_tailscale_up "$CFG_TS_HOSTNAME" >/dev/null 2>&1 || \
          warn "Tailscale reconnect failed; the next watchdog cycle will retry"
      else
        warn "Tailscale reconnect needs an auth key, but none is configured"
      fi
    fi
    failures=0
    cooldown=300
  done
}

# ── the developer user ───────────────────────────────────────────────────────
# The image bakes `developer`; a manifest may name another `repo.user`. Same
# shape as the Dockerfile's useradd, so either name gets sudo and docker.
ensure_repo_user() {
  if ! id "$CFG_REPO_USER" >/dev/null 2>&1; then
    useradd -m -s /bin/bash "$CFG_REPO_USER"
    sudoers_grant_all "$CFG_REPO_USER"
    getent group docker >/dev/null 2>&1 && usermod -aG docker "$CFG_REPO_USER"
    log "created user $CFG_REPO_USER"
  fi
  CFG_HOME="$(getent passwd "$CFG_REPO_USER" | cut -d: -f6)"
  [ -n "$CFG_HOME" ] || fatal "no home directory for $CFG_REPO_USER"
  apply_sudo_policy
}

# prepare_caches -- the package-manager cache volumes the manifest names (`cache[].path`, the
# engine's container/cache.ts) arrive empty and root's: each mount point becomes the repository
# user's before any hook installs into it. Not recursive: what a volume already holds was written
# by the same user in another pod that shares it. A path outside /var/cache/hq is refused.
prepare_caches() {
  local p n=0
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      /var/cache/hq/*/*|*..*) fatal "cache path $p is not a directory of /var/cache/hq" ;;
      /var/cache/hq/?*) ;;
      *) fatal "cache path $p is not a directory of /var/cache/hq" ;;
    esac
    mkdir -p "$p"
    chown "$CFG_REPO_USER:$CFG_REPO_USER" "$p"
    n=$((n + 1))
  done < <(jq -r '.cache // [] | .[].path' "$FACTORY_MANIFEST")
  [ "$n" -eq 0 ] || log "caches: $n package-manager cache volume(s) under /var/cache/hq"
}

# prepare_volumes -- a volume the dev-container file asks for arrives empty and root's: it is the developer's.
prepare_volumes() {
  local p
  while IFS= read -r p; do
    [ -d "$p" ] || continue
    [ "$(stat -c %u "$p")" != 0 ] || chown "$CFG_REPO_USER:$CFG_REPO_USER" "$p" 2>/dev/null || true
  done < <(jq -r '.container.volumes // [] | .[].target' "$FACTORY_MANIFEST")
}

# ── what the developer may do as root: FACTORY_SUDO ─────────────────────────
# `none` (what a missing or empty variable means, so a setting dropped on its way here fails
# closed): no sudo rule at all for the developer and no `docker` group. `setup` (what the engine
# asks for by default) is the same, and the setup commands of the dev-container file may be root
# (setup_identity).
# `full`: the developer's user has passwordless `sudo` for everything, which is what a hook
# that installs a package or a developer who wants a root shell expects, and only a pod
# that asks for it by name has it. It also means a process running as the developer (a
# coding agent, an install script) can become root and, root being exempt from the egress
# lockdown below, leave the pod's proxy behind. `narrow` sits between: sudo runs only the
# few commands the pod itself offers (FACTORY_SUDO_NARROW_COMMANDS) and whatever the
# operator lists in FACTORY_SUDO_ALLOW, the developer leaves the `docker` group unless
# features.innerDocker is on (that group is root by another name), and, in the
# pod's `net`, the lockdown stops exempting every root process (see
# egress_lockdown_apply). The knob is a container environment variable
# (`net.env` / `compose.env`) or, for a member, a value of `env.static` (the
# engine's env file): an operator who wants it sets it there. An unknown value
# is `narrow`, never `full`: a typo must not turn a security setting off. The image bakes
# no sudo rule: `full` writes the developer's rule at start.
FACTORY_SUDOERS_DIR="${FACTORY_SUDOERS_DIR:-/etc/sudoers.d}"
# One drop-in holds the blanket rules (the image writes the developer's line
# into it; a created repo.user is appended). Not in /etc/sudoers itself, so a
# policy change never rewrites the file sudo is started from.
FACTORY_SUDOERS_USERS="${FACTORY_SUDOERS_USERS:-$FACTORY_SUDOERS_DIR/factory-users}"
FACTORY_SUDOERS_NARROW="${FACTORY_SUDOERS_NARROW:-$FACTORY_SUDOERS_DIR/factory-narrow}"
# The commands `narrow` allows. Each is one exact command line (sudoers reads ""
# as NO arguments): a shell, an interpreter or an option that names a directory
# of hooks would be root.
FACTORY_SUDO_NARROW_COMMANDS=(
  '/usr/sbin/update-ca-certificates ""'
  "/usr/bin/pg_ctlcluster ${FACTORY_PG_MAJOR:-15} main start"
  "/usr/bin/pg_ctlcluster ${FACTORY_PG_MAJOR:-15} main stop"
  "/usr/bin/pg_ctlcluster ${FACTORY_PG_MAJOR:-15} main restart"
  "/usr/bin/pg_ctlcluster ${FACTORY_PG_MAJOR:-15} main reload"
  "/usr/bin/pg_ctlcluster ${FACTORY_PG_MAJOR:-15} main status"
)
# Commands that are root whatever their arguments; refused in FACTORY_SUDO_ALLOW.
FACTORY_SUDO_ALLOW_REFUSED='sh|bash|dash|zsh|ksh|csh|tcsh|fish|env|su|sudo|doas|nsenter|unshare|chroot|setpriv|python[0-9.]*|perl|ruby|node|tsx|vi|vim|nano|less|more|find|xargs|awk|gawk|sed|tee|cp|mv|dd|chmod|chown|mount|docker|ssh|scp|curl|wget|nc|socat|tmux|screen|script|gdb|strace'

# factory_setting NAME -- a setting of the container: its environment, else the
# engine's env file (the member's `env.static`; net has none). Parsed, never
# sourced (factory_env_value).
factory_setting() {
  factory_env_value "$1" 2>/dev/null || true
}

# factory_sudo_mode -- `full`, `narrow` or `none` (see above).
factory_sudo_mode() {
  local v
  v="$(factory_setting FACTORY_SUDO)"
  case "$v" in
    full) echo full ;;
    narrow) echo narrow ;;
    ""|none|setup) echo none ;; # setup: the setup commands alone (setup_identity)
    *) warn "FACTORY_SUDO='$v' is not full, narrow, setup or none; treating it as narrow"; echo narrow ;;
  esac
}

# factory_tailnet_mode -- `deny` (the default) or `allow`: may a process of a
# member open a NEW connection to the tailnet (see apply_egress_lockdown). An
# unknown value is `deny`, never `allow`: a typo must not open the tailnet.
factory_tailnet_mode() {
  local v
  v="$(factory_setting FACTORY_TAILNET)"
  case "$v" in
    allow) echo allow ;;
    "") echo deny ;;
    *) [ "$v" = deny ] || warn "FACTORY_TAILNET='$v' is not deny or allow; treating it as deny"; echo deny ;;
  esac
}

# sudoers_grant_all USER -- the blanket rule, once.
sudoers_grant_all() {
  local u="$1" line
  line="$u ALL=(ALL) NOPASSWD:ALL"
  mkdir -p "$FACTORY_SUDOERS_DIR"
  grep -qxF "$line" "$FACTORY_SUDOERS_USERS" 2>/dev/null || printf '%s\n' "$line" >> "$FACTORY_SUDOERS_USERS"
  chmod 0440 "$FACTORY_SUDOERS_USERS"
}

# sudoers_narrow_render USER -- the narrow drop-in on stdout. Entries of
# FACTORY_SUDO_ALLOW (whitespace or comma separated absolute paths of
# executables; any arguments are then allowed, so list only what is not a way to
# run other programs) that are not safe are refused with a warning.
sudoers_narrow_render() {
  local u="$1" cmd entry base i last
  local -a list=()
  for cmd in "${FACTORY_SUDO_NARROW_COMMANDS[@]}"; do list+=("$cmd"); done
  for entry in $(factory_setting FACTORY_SUDO_ALLOW | tr ',' ' '); do
    case "$entry" in
      /*) ;;
      *) warn "FACTORY_SUDO_ALLOW: '$entry' is not an absolute path; ignored"; continue ;;
    esac
    case "$entry" in
      *[!A-Za-z0-9_./+-]*|*..*|*//*) warn "FACTORY_SUDO_ALLOW: '$entry' holds a character sudoers would read as syntax; ignored"; continue ;;
    esac
    base="${entry##*/}"
    if printf '%s' "$base" | grep -Eqx "$FACTORY_SUDO_ALLOW_REFUSED"; then
      warn "FACTORY_SUDO_ALLOW: '$entry' runs other programs as root; ignored"
      continue
    fi
    if [ ! -x "$entry" ] || [ -d "$entry" ]; then
      warn "FACTORY_SUDO_ALLOW: '$entry' is not an executable file; ignored"
      continue
    fi
    list+=("$entry")
  done
  echo "# Written by /opt/factory/entrypoint.sh on every start (FACTORY_SUDO=narrow). Do not edit."
  echo "Cmnd_Alias FACTORY_POD_COMMANDS = \\"
  last=$((${#list[@]} - 1))
  for i in "${!list[@]}"; do
    if [ "$i" -lt "$last" ]; then printf '    %s, \\\n' "${list[$i]}"; else printf '    %s\n' "${list[$i]}"; fi
  done
  echo "$u ALL=(root) NOPASSWD: FACTORY_POD_COMMANDS"
}

# sudo_grants_any USER -- true when sudo would run ANY command for USER at all
# (a password-less one or not): the check behind FACTORY_SUDO=none. A user with
# no rule gets "is not allowed to run sudo" and no "may run the following".
sudo_grants_any() {
  sudo -n -l -U "$1" 2>&1 | grep -Eq 'may run the following commands|\(ALL( *: *ALL)?\)'
}

# drop_docker_group MODE -- the docker group is root by another name (`docker
# run --network host -u 0` leaves the lockdown as root). Only a pod that asked
# for an inner daemon keeps it, with a warning.
drop_docker_group() {
  local u
  if [ "${CFG_INNER_DOCKER:-false}" = "true" ]; then
    warn "FACTORY_SUDO=$1 with features.innerDocker: $CFG_REPO_USER stays in the docker group, which is root (a container on the host network leaves the egress lockdown)"
    return 0
  fi
  for u in developer "$CFG_REPO_USER"; do
    if id -nG "$u" 2>/dev/null | tr ' ' '\n' | grep -qx docker; then gpasswd -d "$u" docker >/dev/null 2>&1 || true; fi
  done
}

# sudo_grants_all USER -- true when sudo would run ANY command for USER without a
# password (some other rule: an older image's line in /etc/sudoers, a derived
# image's own). Read from sudo itself, so no rule is missed by a text match.
sudo_grants_all() {
  sudo -n -l -U "$1" 2>/dev/null | grep -Eq '\(ALL( *: *ALL)?\) +(NOPASSWD: *)?ALL$'
}

# apply_sudo_policy -- idempotent, run for the repo user on every start and every
# `docker exec` that re-runs ensure_repo_user. Refuses (fatal) when `narrow` was
# asked for and cannot be made true: a security setting is never quietly off.
apply_sudo_policy() {
  local mode u tmp
  mode="$(factory_sudo_mode)"
  mkdir -p "$FACTORY_SUDOERS_DIR"
  if [ "$mode" = full ]; then
    # The image bakes no blanket rule, so it is written here (once: the grant is idempotent), which
    # also brings a container back from narrow or none that was restarted in place.
    if [ -e "$FACTORY_SUDOERS_NARROW" ]; then
      rm -f "$FACTORY_SUDOERS_NARROW"
      log "sudo: full (the narrow list was removed)"
    fi
    for u in developer "$CFG_REPO_USER"; do
      if id "$u" >/dev/null 2>&1; then sudoers_grant_all "$u"; fi
    done
    return 0
  fi
  if [ "$mode" = none ]; then
    # No sudo rule at all for the developer. Root's own `sudo -u` (this
    # script, the hooks) is not a rule of the developer's and keeps working.
    rm -f "$FACTORY_SUDOERS_NARROW" "$FACTORY_SUDOERS_USERS"
    if sudo_grants_any "$CFG_REPO_USER"; then
      fatal "FACTORY_SUDO=none, but sudo still lets $CFG_REPO_USER run something (another sudoers rule, e.g. a line in /etc/sudoers of a derived image); remove it or unset FACTORY_SUDO"
    fi
    drop_docker_group "none"
    log "sudo: none ($CFG_REPO_USER has no sudo)"
    return 0
  fi
  tmp="$FACTORY_SUDOERS_NARROW.tmp"
  sudoers_narrow_render "$CFG_REPO_USER" > "$tmp" || { rm -f "$tmp"; fatal "FACTORY_SUDO=narrow: the sudoers list could not be rendered"; }
  chmod 0440 "$tmp"
  # A sudoers file that does not parse stops sudo for root too (every `sudo -u`
  # of this script), so it is checked before it can be read.
  if command -v visudo >/dev/null 2>&1 && ! visudo -cf "$tmp" >/dev/null 2>&1; then
    rm -f "$tmp"
    fatal "FACTORY_SUDO=narrow: the generated sudoers list does not parse (visudo -c); check FACTORY_SUDO_ALLOW"
  fi
  mv -f "$tmp" "$FACTORY_SUDOERS_NARROW"
  rm -f "$FACTORY_SUDOERS_USERS"
  if sudo_grants_all "$CFG_REPO_USER"; then
    fatal "FACTORY_SUDO=narrow, but sudo still lets $CFG_REPO_USER run anything (another sudoers rule, e.g. a line in /etc/sudoers of a derived image); remove it or unset FACTORY_SUDO"
  fi
  drop_docker_group "narrow"
  log "sudo: narrow ($CFG_REPO_USER may run only the pod's own commands)"
}

# The pod's own daemons (tailscaled, the proxy's connection keeper) carry a
# group of their own, so the egress lockdown can exempt THEM and not every
# process that happens to be root (below).
FACTORY_INFRA_GID="${FACTORY_INFRA_GID:-1900}"
FACTORY_INFRA_ACTIVE=0
FACTORY_INFRA_PREFIX=()
# factory_infra_decide -- `net` only, before anything it starts: is the gid
# exemption in force? Only under FACTORY_SUDO=narrow or none with a lockdown
# chain at all (the proxy on, or the tailnet denied), and only when setpriv can
# really start a process under the group; otherwise root stays exempt, loudly,
# because a lockdown that breaks the tailnet is worse.
factory_infra_decide() {
  FACTORY_INFRA_ACTIVE=0
  FACTORY_INFRA_PREFIX=()
  [ "$(factory_sudo_mode)" != full ] || return 0
  factory_lockdown_wanted || return 0
  if command -v setpriv >/dev/null 2>&1 && setpriv --regid "$FACTORY_INFRA_GID" --keep-groups true >/dev/null 2>&1; then
    FACTORY_INFRA_ACTIVE=1
    FACTORY_INFRA_PREFIX=(setpriv --regid "$FACTORY_INFRA_GID" --keep-groups)
  else
    warn "FACTORY_SUDO=narrow: setpriv cannot start the pod's daemons under group $FACTORY_INFRA_GID; the egress lockdown keeps exempting root"
  fi
}

# Runs a command as repo.user, in repo.path, with the env file sourced when
# it exists. `set -a` so every line of the file is exported, the same way
# the .bashrc login path does it.
#
# sudo RESETS the environment, so a hook sees the env file and nothing this
# process holds -- in particular none of the RESERVED values (FACTORY_BROKER_SECRET,
# TAILSCALE_AUTH_KEY, ...). `hooks.env` is the manifest's explicit allow-list
# of reserved names a hook may additionally see (a repo's provision hook may need the
# git credential, for example to mint a worker token); EXACTLY those names
# are passed through with `--preserve-env=`, by name, never as argv values.
# The list is validated by the schema to contain only reserved names.
factory_hook_env_names() {
  jq -r '.hooks.env // [] | join(",")' "$FACTORY_MANIFEST" 2>/dev/null || true
}

# What every command of the developer's starts with. Its arguments: a file with an environment to read first (or
# nothing), the env file, the folder, the command.
FACTORY_USER_SHELL='
    shellenv="$1"; envf="$2"; dir="$3"; shift 3
    if [ -f "$shellenv" ]; then . "$shellenv"; fi
    if [ -f "$envf" ]; then set -a; . "$envf"; set +a; fi
    cd "$dir" && eval "$1"'

as_user() {
  local names
  local -a keep=()
  names="$(factory_hook_env_names)"
  [ -z "$names" ] || keep=("--preserve-env=$names")
  sudo "${keep[@]}" -u "$CFG_REPO_USER" -H bash -c "$FACTORY_USER_SHELL" _ "" "$CFG_ENV_PATH" "$CFG_REPO_DIR" "$@"
}

# What the image brings along (images built by `hq devcontainer build`): the entrypoints and commands of its
# Features and of the image it was built from, as the standard's tools would run them, and whose image it is.
FACTORY_IMAGE_RUNS="${FACTORY_IMAGE_RUNS:-/opt/factory/image-runs.json}"

# ── the setup commands of the dev-container file, and root ──────────────────
# An editor gives them `sudo`, or root itself where the file or its image is written for root, and installing a
# package is what they do with it. FACTORY_SUDO=setup (what the engine asks for unless the fleet says otherwise)
# gives them the same, and nobody else: a terminal and an agent are not started here.
#
#   root       the image's user is root (`hq devcontainer build` writes it down): they run as root, in the
#              developer's home, and what they leave there and in the clone becomes the developer's;
#   sudo       they run as the developer with the container's own capabilities in the ambient set, which
#              factory-sudo turns into root for one command. Nothing is gained on the way, so `no-new-privileges`
#              holds for the whole container, and the set ends with the process that has it;
#   developer  they run as a terminal does: under narrow and none, and under full, where sudo works for everyone.
setup_identity() {
  local mode
  mode="$(factory_setting FACTORY_SUDO)"
  case "$mode" in
    setup | full)
      if [ -r "$FACTORY_IMAGE_RUNS" ] && jq -e '.root == true' "$FACTORY_IMAGE_RUNS" >/dev/null; then echo root
      elif [ "$mode" = setup ]; then echo sudo
      else echo developer; fi ;;
    *) echo developer ;;
  esac
}

# setup_prefix -- SETUP_PREFIX, what follows `sudo` to start a command as setup_identity says.
setup_prefix() {
  local held caps="" i
  case "$1" in
    root)
      SETUP_PREFIX=(env "HOME=$CFG_HOME" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory "GIT_CONFIG_VALUE_0=*") ;;
    sudo)
      held=$((16#$(sed -n 's/^CapPrm:[[:space:]]*//p' /proc/self/status)))
      for ((i = 0; i < 63; i++)); do
        [ $((held >> i & 1)) = 0 ] || caps="$caps,+cap_$i"
      done
      SETUP_PREFIX=(setpriv --reuid "$CFG_REPO_USER" --regid "$CFG_REPO_USER" --init-groups
        --inh-caps "${caps#,}" --ambient-caps "${caps#,}"
        env "HOME=$CFG_HOME" "USER=$CFG_REPO_USER" "LOGNAME=$CFG_REPO_USER") ;;
    *) SETUP_PREFIX=(-u "$CFG_REPO_USER" -H) ;;
  esac
}

# as_setup COMMAND -- a setup command, with what shell_env_of_setup read.
as_setup() {
  local names
  local -a keep=()
  names="$(factory_hook_env_names)"
  [ -z "$names" ] || keep=("--preserve-env=$names")
  sudo "${keep[@]}" "${SETUP_PREFIX[@]}" bash -c "$FACTORY_USER_SHELL" _ "$SETUP_SHELL_ENV" "$CFG_ENV_PATH" "$CFG_REPO_DIR" "$@"
}

# shell_env_of_setup -- SETUP_SHELL_ENV, a file with what a terminal in the clone has in its environment. An
# image switches its languages on in the shell's own files (mise, rbenv, nvm in ~/.bashrc), so an editor reads
# them before it runs a file's commands, and so does this. The shell's own output is dropped.
shell_env_of_setup() {
  SETUP_SHELL_ENV="$(mktemp)"
  [ "$1" = root ] || chown "$CFG_REPO_USER" "$SETUP_SHELL_ENV"
  (cd "$CFG_REPO_DIR" && sudo "${SETUP_PREFIX[@]}" timeout -k 5 30 bash -lic 'export -p > "$1"' _ "$SETUP_SHELL_ENV") </dev/null >/dev/null 2>&1 \
    || warn "the developer's shell did not start in 30 seconds or failed: the hooks run without what it sets"
}

# ── sshd + authorized keys ────────────────────────────────────────
# sshd's AuthorizedKeysCommand runs /usr/local/bin/factory-authorized-keys as
# `nobody`, with none of this container's env, so the SOURCE and the identity
# it needs are written to world-readable files it reads on every handshake:
#   $FACTORY_STATE_DIR/ssh/keysource   github-keys | sshid | list
#   $FACTORY_STATE_DIR/ssh/login       the GitHub login (github-keys)
#   $FACTORY_STATE_DIR/ssh/sshid       the sshid.io username (sshid)
#   $FACTORY_STATE_DIR/ssh/keys        the static keys (list)
# `github-keys` is the default: https://github.com/<login>.keys is the SAME
# identity that authorised the provision. `sshid` is a third-party authority and
# is opt-in.
write_ssh_keysource() {
  local d="$FACTORY_STATE_DIR/ssh"
  mkdir -p "$d"
  printf '%s\n' "$CFG_SSH_KEYSOURCE" > "$d/keysource"
  printf '%s\n' "$CFG_USER" > "$d/login"
  printf '%s\n' "$CFG_SSHID_USER" > "$d/sshid"
  jq -r ".access.ssh.users[\"$CFG_USER\"].keys // [] | .[]" "$FACTORY_MANIFEST" > "$d/keys"
  chmod 755 "$d"; chmod 644 "$d"/*
}

# AllowUsers is written at boot rather than baked, because repo.user is a
# manifest value. Debian's sshd_config includes sshd_config.d/*.conf.
#
# A POD MEMBER adds two things to the same file: its own `Port`
# (every member's sshd is a distinct port on the pod's one tailnet address)
# and the pod's SHARED host keys (`net` mints one ed25519 + one rsa pair into
# the pod-state volume once), so `ssh dev-<user>` shows ONE key before and
# after any switch. A `HostKey` line replaces sshd's defaults, so the
# container's own /etc/ssh keys are never offered. The keys are waited for
# briefly: compose starts a member only once `net` is healthy, but a member
# restarted on its own may race a fresh pod-state volume.
factory_sshd_pod_conf() {
  printf 'AllowUsers %s\n' "$CFG_REPO_USER"
  # What a session may carry out of the container (every role). A forwarded
  # agent hands every process in the pod the person's keys, and a reverse
  # forward or a tunnel device is a path from the pod back to their machine;
  # only LOCAL forwards stay (an editor's, a preview's: `ssh -L`).
  printf '%s\n' \
    'AllowAgentForwarding no' \
    'AllowTcpForwarding local' \
    'AllowStreamLocalForwarding local' \
    'GatewayPorts no' \
    'PermitTunnel no' \
    'X11Forwarding no' \
    'PermitUserEnvironment no'
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  [ -z "${CFG_SSH_PORT:-}" ] || printf 'Port %s\n' "$CFG_SSH_PORT"
  local hk="$FACTORY_POD_STATE_DIR/hostkeys"
  printf 'HostKey %s/ssh_host_ed25519_key\n' "$hk"
  printf 'HostKey %s/ssh_host_rsa_key\n' "$hk"
}

# ensure_own_hostkeys -- a standalone container's own host keys. An image built from a repository's own
# dev-container file carries none (a key in an image is everybody's who can pull it): they are made at the
# container's first boot, and those that exist stay. A pod member uses the pod's shared ones.
ensure_own_hostkeys() {
  [ "${CFG_POD_ROLE:-}" != "repo" ] || return 0
  ssh-keygen -A >/dev/null || fatal "sshd's host keys could not be made in /etc/ssh"
}

write_sshd_pod_conf() {
  local d="${FACTORY_SSHD_CONFIG_DIR:-/etc/ssh/sshd_config.d}"
  mkdir -p "$d"
  if [ "${CFG_POD_ROLE:-}" = "repo" ]; then
    local hk="$FACTORY_POD_STATE_DIR/hostkeys" _
    for _ in $(seq 1 15); do
      [ -s "$hk/ssh_host_ed25519_key" ] && [ -s "$hk/ssh_host_rsa_key" ] && break
      sleep 1
    done
    if ! { [ -s "$hk/ssh_host_ed25519_key" ] && [ -s "$hk/ssh_host_rsa_key" ]; }; then
      fatal "the pod's shared host keys are not in $hk after 15s; the pod's net container mints them (ensure_pod_hostkeys) -- is it running?"
    fi
  fi
  factory_sshd_pod_conf > "$d/factory.conf"
}

# ── the ssh keys' lifecycle ───────────────────────────────────────────
# ssh_keys machine: what the pod remembers of its key SOURCE, so a revoked key
# cannot outlive the source that revoked it. One word in
# $FACTORY_STATE_DIR/ssh/keys.state (absent = UNSET), the last good answer in
# keys.cache, the epoch second it was fetched in keys.fetched. Read by
# factory-authorized-keys (sshd's command, as `nobody`), written ONLY here, as
# root, under one lock. sshd has no other source (AuthorizedKeysFile none).
#
#   state         meaning
#   UNSET         nothing usable is cached (never asked, or the cache expired)
#   FRESH         the source's last answer held keys; they are cached
#   STALE         the source could not be asked since FRESH; the last answer
#                 is kept, for at most 24 hours from when it was fetched
#   EMPTY_SOURCE  the source answered with no key at all; nothing is cached
#
#   event          the prefetch saw
#   answer_keys    the source answered with at least one key
#   answer_empty   the source answered with nothing (an answer, not an error)
#   answer_error   the source could not be asked (error, timeout, unreachable)
#   expire         an error with the cached answer more than 24 hours old
#
#   state         answer_keys  answer_empty   answer_error   expire
#   UNSET         FRESH        EMPTY_SOURCE   UNSET          refused
#   FRESH         FRESH        EMPTY_SOURCE   STALE          UNSET
#   STALE         FRESH        EMPTY_SOURCE   STALE          UNSET
#   EMPTY_SOURCE  FRESH        EMPTY_SOURCE   EMPTY_SOURCE   refused
#
# Every state has a way out (any answer from the source). A transition is
# written in the order that fails SAFE: keys first (cache, time, then state, so
# a crash in between leaves a state that serves nothing); an emptying one
# empties the cache first, an expiry moves the state first. The reader serves
# the cache only in FRESH or STALE and only within the ceiling.
ssh_keys_transition() {
  case "$1:$2" in
    UNSET:answer_keys | FRESH:answer_keys | STALE:answer_keys | EMPTY_SOURCE:answer_keys) echo FRESH ;;
    UNSET:answer_empty | FRESH:answer_empty | STALE:answer_empty | EMPTY_SOURCE:answer_empty) echo EMPTY_SOURCE ;;
    UNSET:answer_error) echo UNSET ;;
    FRESH:answer_error | STALE:answer_error) echo STALE ;;
    EMPTY_SOURCE:answer_error) echo EMPTY_SOURCE ;;
    FRESH:expire | STALE:expire) echo UNSET ;;
    *) return 1 ;;
  esac
}

# ssh_keys_put FILE CONTENT -- replace FILE whole (a temp file in its own
# directory, then a rename), world-readable: the reader runs as `nobody`.
ssh_keys_put() {
  local f="$1"
  printf '%s' "$2" > "$f.tmp.$$"
  chmod 644 "$f.tmp.$$"
  mv -f "$f.tmp.$$" "$f"
}

# ssh_keys_apply -- one pass of the machine, with the lock held.
ssh_keys_apply() {
  local d="$FACTORY_STATE_DIR/ssh" ttl="${FACTORY_SSH_KEYS_TTL:-86400}"
  local bin="${FACTORY_AUTHORIZED_KEYS_BIN:-/usr/local/bin/factory-authorized-keys}"
  local cur from next event keys rc=0 at now
  cur="$(state_read "$d/keys.state")"
  case "$cur" in
    UNSET | FRESH | STALE | EMPTY_SOURCE) ;;
    *) cur=UNSET; rm -f "$d/keys.state" ;;
  esac
  now="$(date +%s)"
  # env -u: a sourced entrypoint (sync, tests) must not make the command return at once.
  keys="$(env -u FACTORY_ENTRYPOINT_SOURCED FACTORY_STATE_DIR="$FACTORY_STATE_DIR" "$bin" --live 2>/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ -n "$keys" ]; then event=answer_keys; else event=answer_empty; fi
  else
    event=answer_error
    if [ "$cur" = FRESH ] || [ "$cur" = STALE ]; then
      at="$(cat "$d/keys.fetched" 2>/dev/null || true)"
      case "$at" in '' | *[!0-9]*) at=0 ;; esac
      [ "$((now - at))" -le "$ttl" ] || event=expire
    fi
  fi
  next="$(ssh_keys_transition "$cur" "$event")" || {
    warn "ssh keys: '$event' is refused in state $cur"
    return 0
  }
  case "$event" in
    answer_keys)
      ssh_keys_put "$d/keys.cache" "$keys"$'\n'
      ssh_keys_put "$d/keys.fetched" "$now"$'\n'
      ;;
    answer_empty)
      ssh_keys_put "$d/keys.cache" ""
      ssh_keys_put "$d/keys.fetched" "$now"$'\n'
      ;;
  esac
  from="$cur"
  [ -f "$d/keys.state" ] || from=-
  state_move "$d/keys.state" "$from" "$next" || return 0
  [ "$event" != expire ] || ssh_keys_put "$d/keys.cache" ""
  case "$event" in
    answer_keys)
      log "authorized keys loaded from $CFG_SSH_KEYSOURCE ($(printf '%s\n' "$keys" | grep -c 'ssh-\|ecdsa-' || true) key(s)); AuthorizedKeysCommand asks the source on every connect"
      ;;
    answer_empty)
      warn "source '$CFG_SSH_KEYSOURCE' lists no public SSH keys for $CFG_USER: ssh access is cleared"
      ;;
    answer_error)
      if [ "$next" = STALE ]; then
        warn "source '$CFG_SSH_KEYSOURCE' cannot be asked: keeping its last answer for at most 24 hours from when it was fetched"
      else
        warn "no public SSH keys from source '$CFG_SSH_KEYSOURCE' for $CFG_USER could be fetched (sshd will retry the source on each connect)"
      fi
      ;;
    expire)
      warn "source '$CFG_SSH_KEYSOURCE' has not answered for 24 hours: ssh keys cleared"
      ;;
  esac
}

# Record the key SOURCE's current answer (boot, every `container sync`, and
# supervise_ssh_keys). sshd itself asks the source on every handshake; this is
# only the last good answer for when it cannot, never a second source of keys.
prefetch_authorized_keys() {
  local d="$FACTORY_STATE_DIR/ssh"
  # shellcheck disable=SC1090
  . "${FACTORY_STATE_LIB:-/usr/local/lib/factory/state.sh}"
  mkdir -p "$d"; chmod 755 "$d"
  (
    flock 9 || exit 1
    ssh_keys_apply
  ) 9>>"$d/keys.lock"
}

# Hourly, so "the last good answer" is the last hour's and not the boot's.
supervise_ssh_keys() {
  local every="${FACTORY_SSH_KEYS_REFRESH_SECONDS:-3600}"
  while sleep "$every"; do
    prefetch_authorized_keys >/dev/null 2>&1 || true
  done
}

# sshd_listening PORT -- true once something listens on that TCP port.
sshd_listening() {
  ss -tln 2>/dev/null | grep -Eq "(^|:)$1[[:space:]]"
}

start_sshd() {
  # A pod member listens on ITS port (write_sshd_pod_conf); everything else on :22.
  local port="${CFG_SSH_PORT:-22}" _
  [ "${CFG_POD_ROLE:-}" = "repo" ] || port=22
  mkdir -p /var/run/sshd
  /usr/sbin/sshd -t || fatal "sshd configuration is invalid"
  /usr/sbin/sshd -D &
  SSHD_PID=$!
  for _ in $(seq 1 15); do
    if ! kill -0 "$SSHD_PID" 2>/dev/null; then
      fatal "sshd exited before listening on :$port"
    fi
    if sshd_listening "$port"; then
      log "sshd started on :$port (pid $SSHD_PID)"
      break
    fi
    sleep 1
  done
  if ! sshd_listening "$port"; then
    fatal "sshd did not listen on :$port within 15s"
  fi
  if [ "$CFG_MOSH" = "true" ]; then
    if command -v mosh-server >/dev/null 2>&1; then
      log "mosh enabled (mosh-server present; UDP 60000-61000 is opened by the host firewall)"
    else
      warn "features.mosh is on but mosh-server is not in this image"
    fi
  fi
}

# ── git credential ──────────────────────────────────
# No GitHub token is ever stored. The pod holds ONE capability (broker.env, a
# 0600 file that ROOT owns, in /run/factory): the gateway's broker URL, the person this pod
# works as, and a secret derived from that person under the gateway's own key
# (plus, when the gateway sits behind Cloudflare Access, this pod's service
# token). `factory-brokerd`, a root process started here, reads it once and answers on a
# unix socket; the developer's user, and so a coding agent, can read neither the file nor the
# process's memory. On every git operation `factory-git-credential` asks that socket and relays the
# answer -- a short-lived GitHub App installation token, which lives
# in git's memory for that one operation and in no file. Reads and pushes both go
# to GitHub directly; which branches may move is the repository's own rules.
# `provision` probes the broker for every repository first, so a pod that boots
# can clone.
#
# A host with NO gateway (an agent's sandbox, a CI runner) has no broker. Its
# host spec names the variable the platform puts a git token in (`git.tokenEnv`),
# and the engine mounts that token read-only at $TOKEN_SECRET (a file, never an
# environment value; 0600 root, so the repo user cannot read the mount itself).
# write_git_credentials copies it into a 0600 file the developer owns, and the
# same helper answers git with it. A pod gets exactly one of the two: the engine
# never hands both, and a container that is handed both stops.
GIT_CRED_HELPER=/usr/local/bin/factory-git-credential
BROKER_FILE="${FACTORY_BROKER_FILE:-/run/factory/broker.env}"
BROKER_SOCKET="${FACTORY_BROKER_SOCKET:-/run/factory/broker.sock}"
TOKEN_SECRET="${FACTORY_TOKEN_SECRET:-/run/secrets/git-token}"
# The pod's egress proxy (manifest `egress.proxy`) re-signs TLS with a CA the
# engine generated and compose mounts read-only at $FACTORY_EGRESS_CA. The
# system store must trust it before the first clone, and the runtimes that
# ship their own roots (Node) are pointed at it by the env file.
# Absent file = no proxy = nothing to do.
# The egress LOCKDOWN (net only). The proxy
# is DNS-steered, so a workload that dials a literal address walks around it;
# this chain in the pod's one network namespace is what makes the proxy the
# boundary rather than a suggestion. For every member's processes (they all
# share this namespace) a new outbound connection may go to: the loopback,
# the proxy (its DNS and HTTP(S)) and, only under FACTORY_TAILNET=allow, the
# tailnet -- and nothing else, as the kernel's "admin prohibited" answer rather
# than a hang. By default (`pod.tailnet: deny`) a member's process cannot dial
# the tailnet at all: not the developer's own machines, not the host's
# address, not another developer's pod; what reaches the pod (ssh, mosh, a dev
# server) is answered through the ESTABLISHED rule. The chain exists even with
# no proxy then, refusing the tailnet ranges alone. Root (uid 0) is exempt: tailscaled
# and sshd run as root and must reach the coordination server, the relays
# and the peers directly. The developer's user has passwordless sudo, so the
# chain stops an agent or a dependency reaching for an address, not a
# person who wants to; the proxy's log is the audit either way.
# Off (no FACTORY_EGRESS_PROXY_IP and FACTORY_TAILNET=allow): the chain is
# removed, so turning both off restores the open namespace on the next boot.
FACTORY_EGRESS_CHAIN="FACTORY_EGRESS"
# egress_front_iface PROXY_IP -- the interface of this namespace that is on the pod's own
# `front` network: the one global IPv4 interface that is neither the tailnet's nor on the
# proxy's /24 (the egress network). Prints its name; non-zero when there is not exactly one.
egress_front_iface() {
  local prefix="${1%.*}." tailnet_if="${FACTORY_POD_TAILNET_IFACE:-tailscale0}" name addr found="" n=0
  while read -r name addr; do
    [ "$name" != lo ] && [ "$name" != "$tailnet_if" ] || continue
    case "${addr%%/*}" in "$prefix"*) continue ;; esac
    found="$name"
    n=$((n + 1))
  done < <(ip -o -4 addr show scope global 2>/dev/null | awk '{print $2, $4}')
  [ "$n" = 1 ] || return 1
  printf '%s\n' "$found"
}
# egress_lockdown_apply TOOL PROXY_IP TAILNET_RANGE PROXY_ON DENY_TAILNET
#   PROXY_ON=1   the proxy is the boundary: new connections go to lo, the proxy
#                (+ the tailnet unless DENY_TAILNET=1) and nothing else.
#   PROXY_ON=0   no proxy, so the rest of the network stays open; the chain
#                exists only to refuse the tailnet (DENY_TAILNET=1).
egress_lockdown_apply() {
  local tool="$1" proxy_ip="$2" tailnet="$3" proxy_on="$4" deny="$5"
  local iface="${FACTORY_POD_TAILNET_IFACE:-tailscale0}" chain="$FACTORY_EGRESS_CHAIN"
  # Every rule must be written: the caller treats a failure as a pod that
  # cannot start, so no line here is allowed to be skipped.
  "$tool" -N "$chain" 2>/dev/null || "$tool" -F "$chain" || return 1
  "$tool" -A "$chain" -o lo -j RETURN || return 1
  "$tool" -A "$chain" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN || return 1
  # Root is exempt; under FACTORY_SUDO=narrow or none only the pod's own
  # daemons are (root AND the infra group, factory_infra_decide), so a root
  # command sudo still allows, or any process that reaches root, stays locked down.
  if [ "${FACTORY_INFRA_ACTIVE:-0}" = 1 ]; then
    "$tool" -A "$chain" -m owner --uid-owner 0 --gid-owner "$FACTORY_INFRA_GID" -j RETURN || return 1
  else
    "$tool" -A "$chain" -m owner --uid-owner 0 -j RETURN || return 1
  fi
  if [ -n "$proxy_ip" ]; then
    # The proxy's management API (net's reload, factory-pod-connections) is
    # root's alone: a member's unprivileged process cannot even connect (and,
    # with FACTORY_SUDO=narrow or none, neither can a root that is not the pod's own).
    if [ -n "${FACTORY_EGRESS_MANAGEMENT_PORT:-}" ]; then
      "$tool" -A "$chain" -d "$proxy_ip" -p tcp --dport "$FACTORY_EGRESS_MANAGEMENT_PORT" -j REJECT || return 1
    fi
    "$tool" -A "$chain" -d "$proxy_ip" -j RETURN || return 1
  fi
  # The sshd of each ISOLATED member (repos[].pod.isolated: its own network
  # namespace on the pod's egress network): exactly `ip:port`, nothing wider,
  # so a jump through a shared member's sshd reaches it and a literal
  # address around the proxy still fails. IPv4 only; an entry that is not
  # `a.b.c.d:port` is an error (the pod cannot start), never skipped.
  if [ "$proxy_on" = 1 ] && [ "$tool" = iptables ] && [ -n "${FACTORY_POD_JUMP_TARGETS:-}" ]; then
    local target jump_ip jump_port
    local -a jump_list
    IFS=, read -r -a jump_list <<< "$FACTORY_POD_JUMP_TARGETS"
    for target in "${jump_list[@]}"; do
      [[ "$target" =~ ^([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([0-9]{1,5})$ ]] || return 1
      jump_ip="${BASH_REMATCH[1]}"
      jump_port="${BASH_REMATCH[2]}"
      "$tool" -A "$chain" -d "$jump_ip" -p tcp --dport "$jump_port" -j RETURN || return 1
    done
  fi
  # The host's own gateway, where it is the host's Traefik by name (a host that is this
  # machine, `http://traefik`): reached over the pod's `front` network, which holds this
  # namespace and that Traefik and nothing else, so it is one interface and one TCP port,
  # never an address (Traefik joins the network after `net` starts, and its address is
  # Docker's to change). The proxy cannot carry it: it is not on that network and refuses
  # private addresses. IPv4 only; a port that is not a number, or no such interface, is an
  # error (the pod cannot start), never skipped.
  if [ "$proxy_on" = 1 ] && [ "$tool" = iptables ] && [ -n "${FACTORY_EGRESS_FRONT_PORTS:-}" ]; then
    local front_if front_port
    local -a front_ports
    front_if="$(egress_front_iface "$proxy_ip")" || return 1
    IFS=, read -r -a front_ports <<< "$FACTORY_EGRESS_FRONT_PORTS"
    for front_port in "${front_ports[@]}"; do
      [[ "$front_port" =~ ^[0-9]{1,5}$ ]] && [ "$front_port" -ge 1 ] && [ "$front_port" -le 65535 ] || return 1
      "$tool" -A "$chain" -o "$front_if" -p tcp --dport "$front_port" -j RETURN || return 1
    done
  fi
  if [ "$proxy_on" = 1 ]; then
    [ "$deny" = 1 ] || "$tool" -A "$chain" -d "$tailnet" -j RETURN || return 1
    "$tool" -A "$chain" -j REJECT || return 1
  else
    # No proxy: the rest of the network stays open and only the tailnet is
    # refused, by its address range AND by the interface it leaves through, so
    # a destination outside both ranges that the tailnet still routes (a
    # subnet another node advertises) is refused too.
    "$tool" -A "$chain" -d "$tailnet" -j REJECT || return 1
    "$tool" -A "$chain" -o "$iface" -j REJECT || return 1
  fi
  "$tool" -C OUTPUT -j "$chain" 2>/dev/null || "$tool" -I OUTPUT 1 -j "$chain" || return 1
}
egress_lockdown_remove() {
  local tool="$1"
  "$tool" -D OUTPUT -j "$FACTORY_EGRESS_CHAIN" 2>/dev/null || true
  "$tool" -F "$FACTORY_EGRESS_CHAIN" 2>/dev/null || true
  "$tool" -X "$FACTORY_EGRESS_CHAIN" 2>/dev/null || true
}
# factory_lockdown_wanted -- is there a chain at all: the proxy is on, or the
# tailnet is refused to a member's processes (FACTORY_TAILNET, default deny).
factory_lockdown_wanted() {
  [ -n "${FACTORY_EGRESS_PROXY_IP:-}" ] || [ "$(factory_tailnet_mode)" = deny ]
}
# Fails CLOSED: a pod that asked for the chain and cannot have it returns
# non-zero, and `factory-pod-front` then refuses to write the front-door marker
# (it reads the chain back), so the healthcheck never passes and no member
# starts. There is no "DNS-steered only" mode.
apply_egress_lockdown() {
  local proxy_on=0 deny=0
  [ -z "${FACTORY_EGRESS_PROXY_IP:-}" ] || proxy_on=1
  [ "$(factory_tailnet_mode)" != deny ] || deny=1
  if [ "$proxy_on" = 0 ] && [ "$deny" = 0 ]; then
    egress_lockdown_remove iptables
    egress_lockdown_remove ip6tables
    return 0
  fi
  local tool
  for tool in iptables ip6tables; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      err "egress lockdown not applied: $tool is not installed; this pod will not start"
      return 1
    fi
  done
  # IPv4: the proxy + the tailnet's CGNAT range. IPv6: the proxy has no v6
  # address, so only the tailnet's ULA range is in play.
  local who="root exempt"
  if [ "${FACTORY_INFRA_ACTIVE:-0}" = 1 ]; then
    who="only the pod's own daemons (root, group $FACTORY_INFRA_GID) exempt"
  fi
  if egress_lockdown_apply iptables "${FACTORY_EGRESS_PROXY_IP:-}" 100.64.0.0/10 "$proxy_on" "$deny" \
     && egress_lockdown_apply ip6tables "" fd7a:115c:a1e0::/48 "$proxy_on" "$deny"; then
    if [ "$proxy_on" = 1 ] && [ "$deny" = 0 ]; then
      if [ "${FACTORY_INFRA_ACTIVE:-0}" = 1 ]; then
        log "egress lockdown: new connections only to $FACTORY_EGRESS_PROXY_IP (the proxy) and the tailnet; $who"
      else
        log "egress lockdown: new connections only to $FACTORY_EGRESS_PROXY_IP (the proxy) and the tailnet; root exempt"
      fi
    elif [ "$proxy_on" = 1 ]; then
      log "egress lockdown: new connections only to $FACTORY_EGRESS_PROXY_IP (the proxy), none to the tailnet; $who"
    else
      log "egress lockdown: no new connection from the pod's processes to the tailnet; $who"
    fi
  else
    err "egress lockdown could not be written (NET_ADMIN? conntrack/owner match?); this pod will not start"
    egress_lockdown_remove iptables
    egress_lockdown_remove ip6tables
    return 1
  fi
}

FACTORY_EGRESS_CA="${FACTORY_EGRESS_CA:-/opt/factory/egress-ca.crt}"
# The CA env vars (NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, …) ride the member's
# env file, but sudo resets the environment, and a hook that installs
# something as root would see a self-signed chain. So the CA
# variables survive sudo (the sudoers line below): that covers every tool that
# reads them, whichever package manager a hook runs, and no tool is configured
# by name.
FACTORY_EGRESS_SUDOERS="/etc/sudoers.d/factory-egress-ca"
# trust_egress_ca FILE -- the one step both roles share: put the proxy's CA in
# the system store. Returns non-zero on failure and NEVER calls fatal, so
# main_net (where nothing after ensure_pod_hostkeys may end the process) can
# use it; install_egress_ca turns a failure into the member's fatal.
trust_egress_ca() {
  install -m 0644 "$1" /usr/local/share/ca-certificates/factory-egress.crt \
    && update-ca-certificates >/dev/null 2>&1
}
install_egress_ca() {
  [ -f "$FACTORY_EGRESS_CA" ] || return 0
  trust_egress_ca "$FACTORY_EGRESS_CA" \
    || fatal "the pod's egress proxy is on but its CA could not be installed into the trust store"
  printf 'Defaults env_keep += "NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE PIP_CERT"\n' > "$FACTORY_EGRESS_SUDOERS.tmp" \
    && chmod 0440 "$FACTORY_EGRESS_SUDOERS.tmp" \
    && mv -f "$FACTORY_EGRESS_SUDOERS.tmp" "$FACTORY_EGRESS_SUDOERS" \
    || warn "sudoers env_keep for the egress CA could not be written"
  # Node reads only its own roots, and the member's env file is not this process's environment: a Node
  # program that main() starts itself (factory-brokerd) refuses the proxy's certificate without this.
  export NODE_EXTRA_CA_CERTS="$FACTORY_EGRESS_CA"
  log "egress proxy CA installed into the trust store"
}

# The machine's own proxy and CA (a company network, an agent's sandbox). The engine
# resolves them on the host (pod/egress.ts machineEgress) and gives a container that
# dials out itself the standard variables in an env file, HTTPS_PROXY / NO_PROXY, and
# the CA mounted read-only at FACTORY_MACHINE_CA (pod/build.ts machineEgressFor). The CA
# joins the system store, so every tool that reads the store trusts it with no per-tool
# setting (git, curl, apt, pip through certifi's fallback); Node reads only its own
# roots, so NODE_EXTRA_CA_CERTS names the mounted file, and Python's requests, curl and pip
# name the rebuilt system bundle (REQUESTS_CA_BUNDLE, CURL_CA_BUNDLE, PIP_CERT, SSL_CERT_FILE).
# The engine puts all of these in the container's own environment (so `docker exec` and
# daemons see them); here they are kept across sudo and written to every login shell
# (write_shell_config), so this boot's own fetches, the clone, the hooks and the developer's
# shell reach out the same way.
FACTORY_MACHINE_SUDOERS="/etc/sudoers.d/factory-machine-egress"
FACTORY_PROXY_VARS="HTTPS_PROXY https_proxy NO_PROXY no_proxy"
FACTORY_MACHINE_CA_VARS="NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE PIP_CERT"
install_machine_egress() {
  local ca="${FACTORY_MACHINE_CA:-}" name v
  for name in $FACTORY_PROXY_VARS; do
    v="$(factory_env_value "$name")" || continue
    export "$name=$v"
  done
  if [ -n "$ca" ]; then
    [ -f "$ca" ] || fatal "FACTORY_MACHINE_CA names $ca, which is not mounted"
    install -m 0644 "$ca" /usr/local/share/ca-certificates/factory-machine.crt \
      && update-ca-certificates >/dev/null 2>&1 \
      || fatal "the machine's CA ($ca) could not be installed into the trust store"
    export NODE_EXTRA_CA_CERTS="$ca"
    for name in SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE PIP_CERT; do
      [ -n "${!name:-}" ] || export "$name=/etc/ssl/certs/ca-certificates.crt"
    done
    log "the machine's CA installed into the trust store"
  fi
  [ -n "${HTTPS_PROXY:-}${https_proxy:-}${ca}" ] || return 0
  printf 'Defaults env_keep += "%s %s"\n' "$FACTORY_PROXY_VARS" "$FACTORY_MACHINE_CA_VARS" > "$FACTORY_MACHINE_SUDOERS.tmp" \
    && chmod 0440 "$FACTORY_MACHINE_SUDOERS.tmp" \
    && mv -f "$FACTORY_MACHINE_SUDOERS.tmp" "$FACTORY_MACHINE_SUDOERS" \
    || fatal "sudoers env_keep for the machine's proxy could not be written"
  log "the machine's proxy is kept for the repo user"
}

# machine_egress_shell_lines -- the `export` lines a login shell needs to reach out as
# this boot does: the machine's proxy variables and, when a CA is mounted, the variables
# that name it, each value single-quoted. Prints nothing when the machine has neither.
machine_egress_shell_lines() {
  local name v
  for name in $FACTORY_PROXY_VARS; do
    v="${!name:-}"
    [ -n "$v" ] && printf 'export %s=%s\n' "$name" "$(sq "$v")"
  done
  if [ -n "${FACTORY_MACHINE_CA:-}" ] && [ -f "$FACTORY_MACHINE_CA" ]; then
    for name in $FACTORY_MACHINE_CA_VARS; do
      v="${!name:-}"
      [ -n "$v" ] && printf 'export %s=%s\n' "$name" "$(sq "$v")"
    done
  fi
  return 0
}

write_git_credentials() {
  local broker=no
  [ -n "${FACTORY_BROKER_URL:-}" ] &&
    [ -n "${FACTORY_BROKER_REPOS:-}" ] &&
    [ -n "${FACTORY_BROKER_SECRET:-}" ] && broker=yes
  if [ -e "$TOKEN_SECRET" ]; then
    [ "$broker" = no ] || fatal "this container was handed both a broker capability and a git token at $TOKEN_SECRET: a pod gets its git credential from one of them (the host spec's \`gateway:\` or its \`git.tokenEnv\`), never both"
    write_git_token
    return 0
  fi
  [ "$broker" = yes ] || return 0
  # The signed repository header is comma-separated owner/name values. Keep
  # shell syntax, line breaks, and empty list entries out of the sourced file.
  case "${FACTORY_BROKER_REPOS}" in
    *[!A-Za-z0-9_./,-]*|,*|*,|*,,*) warn "the broker repository list is malformed; this pod has no git credential"; return 0 ;;
  esac
  # The broker reads broker.env line by line as KEY='value', so a value holding a quote
  # would end its line early; such a value is refused, never escaped.
  case "${FACTORY_BROKER_URL}${FACTORY_BROKER_SUBJECT:-}${FACTORY_BROKER_SECRET}${FACTORY_BROKER_EXPIRY:-}${FACTORY_BROKER_ACCESS_ID:-}${FACTORY_BROKER_ACCESS_SECRET:-}" in
    *\'*) warn "the broker credential holds a quote; this pod has no git credential"; return 0 ;;
  esac
  mkdir -p "$(dirname "$BROKER_FILE")"
  # Created 0600 BEFORE any value is written, and left owned by root: no window in which the
  # file is readable by anyone else, and the developer's user never gets one.
  (
    umask 077
    printf "FACTORY_BROKER_URL='%s'\nFACTORY_BROKER_REPOS='%s'\nFACTORY_BROKER_SUBJECT='%s'\nFACTORY_BROKER_SECRET='%s'\n" \
      "$FACTORY_BROKER_URL" "$FACTORY_BROKER_REPOS" "${FACTORY_BROKER_SUBJECT:-}" "$FACTORY_BROKER_SECRET" > "$BROKER_FILE"
    # The capability's expiry proof, when the engine minted one: the broker sends it
    # beside the capability. Absent (an engine from before it), it sends nothing.
    if [ -n "${FACTORY_BROKER_EXPIRY:-}" ]; then
      printf "FACTORY_BROKER_EXPIRY='%s'\n" "$FACTORY_BROKER_EXPIRY" >> "$BROKER_FILE"
    fi
    # The Cloudflare Access service token that admits this pod to the gateway:
    # both halves or neither. Absent, the broker sends no Access header.
    if [ -n "${FACTORY_BROKER_ACCESS_ID:-}" ] && [ -n "${FACTORY_BROKER_ACCESS_SECRET:-}" ]; then
      printf "FACTORY_BROKER_ACCESS_ID='%s'\nFACTORY_BROKER_ACCESS_SECRET='%s'\n" \
        "$FACTORY_BROKER_ACCESS_ID" "$FACTORY_BROKER_ACCESS_SECRET" >> "$BROKER_FILE"
    fi
  )
  chmod 600 "$BROKER_FILE"
  start_broker || { warn "the pod's broker did not come up; this pod has no git credential"; return 0; }
  GIT_CRED_FILE="$BROKER_SOCKET"
}

# start_broker -- run factory-brokerd as root, kept running (a crash restarts it after 2s), and wait
# until its socket answers. The one holder of the broker capability: the programs the developer's
# user runs ask this socket and never see the file. Returns 1 when it does not come up in 10s.
# A sync runs these functions again in a `docker exec` of a container that has its broker: that one
# stays. A second would take its socket, and `docker exec` has none of what main() exported (the
# proxy's CA), so every agent of the pod would lose the gateway.
supervise_broker() {
  local rc
  while :; do
    rc=0
    factory-brokerd || rc=$?
    warn "factory-brokerd ended (rc $rc); restarting in 2s"
    sleep 2
  done
}
broker_answers() {
  [ -S "$BROKER_SOCKET" ] && curl -fsS -m 5 --unix-socket "$BROKER_SOCKET" http://broker/repos >/dev/null 2>&1
}
start_broker() {
  local i
  broker_answers && return 0
  rm -f "$BROKER_SOCKET"
  supervise_broker &
  BROKER_PID=$!
  for i in $(seq 1 "${FACTORY_BROKER_WAIT:-50}"); do
    [ -S "$BROKER_SOCKET" ] && return 0
    sleep 0.2
  done
  return 1
}

# write_git_token -- the token of a host with no gateway, copied from the read-only
# mount into a file the repo user owns, 0600 from creation. The helper reads it on
# every git operation; nothing puts it in a URL, git's config or an environment.
write_git_token() {
  local f="$CFG_HOME/.config/factory/git-token" token
  token="$(cat "$TOKEN_SECRET")" || fatal "the git token at $TOKEN_SECRET could not be read"
  case "$token" in
    ""|*[!\!-~]*) fatal "the git token at $TOKEN_SECRET is not one token (printable characters, no space or line break)" ;;
  esac
  mkdir -p "$(dirname "$f")"
  ( umask 077; printf '%s\n' "$token" > "$f" )
  chmod 600 "$f"
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_HOME/.config" "$CFG_HOME/.config/factory" "$f"
  GIT_CRED_FILE="$f"
  GIT_CRED_KIND=token
  log "git: the host's token (no gateway on this host)"
}

# git_exclude_tool_dirs DIR -- keep the package manager's store out of every clone's status. On a
# volume the store lands INSIDE the checkout (`.pnpm-store/`), and a repository that does not ignore
# it showed hundreds of files as the agent's work. The clone's own `.git/info/exclude`: nothing the
# repository commits is touched. Idempotent.
git_exclude_tool_dirs() {
  local ex="$1/.git/info/exclude"
  [ -d "$1/.git" ] || return 0
  sudo -u "$CFG_REPO_USER" mkdir -p "$1/.git/info"
  grep -qxF '.pnpm-store/' "$ex" 2>/dev/null || printf '.pnpm-store/\n' | sudo -u "$CFG_REPO_USER" tee -a "$ex" >/dev/null
}

# git_set_credential DIR -- point one clone at the broker helper.
git_set_credential() {
  git_exclude_tool_dirs "$1"
  [ -n "${GIT_CRED_FILE:-}" ] || return 0
  sudo -u "$CFG_REPO_USER" git -C "$1" config credential.helper "$GIT_CRED_HELPER"
  sudo -u "$CFG_REPO_USER" git -C "$1" config credential.useHttpPath true
  [ -z "${GIT_USER_NAME:-}" ]  || sudo -u "$CFG_REPO_USER" git -C "$1" config user.name "$GIT_USER_NAME"
  [ -z "${GIT_USER_EMAIL:-}" ] || sudo -u "$CFG_REPO_USER" git -C "$1" config user.email "$GIT_USER_EMAIL"
}

# git_clone_as_user URL DIR [BRANCH] -- clone with the credential helper
# active for the clone itself (a private repo needs it on the first fetch,
# before the repo config exists).
git_clone_as_user() {
  local -a cred=() branch=() broker_env=()
  [ -z "${GIT_CRED_FILE:-}" ] || cred=(-c "credential.helper=$GIT_CRED_HELPER" -c credential.useHttpPath=true)
  if [ -n "${GIT_CRED_FILE:-}" ]; then
    if [ "${GIT_CRED_KIND:-broker}" = token ]; then broker_env=("FACTORY_TOKEN_FILE=$GIT_CRED_FILE"); else broker_env=("FACTORY_BROKER_SOCKET=$GIT_CRED_FILE"); fi
  fi
  [ -z "${3:-}" ] || branch=(--branch "$3")
  # The helper reads the credential from the broker's socket or the token file. Set HOME explicitly
  # and pass the exact path so sudo's caller-HOME policy cannot hide it.
  sudo -u "$CFG_REPO_USER" -H env GIT_TERMINAL_PROMPT=0 "${broker_env[@]}" git "${cred[@]}" clone "${branch[@]}" "$1" "$2"
}

normalise_repo_url() {
  local u="$1"
  u="${u#http://}"; u="${u#https://}"; u="${u#ssh://}"
  u="${u#git@}"; u="${u#*@}"
  u="${u/:/\/}"; u="${u%/}"; u="${u%.git}"
  printf '%s\n' "$u" | tr '[:upper:]' '[:lower:]'
}

# ── the repo volume's origin machine ──────────────────────────────────
# repo_origin machine: what the entrypoint concludes from reading a preserved
# checkout's `origin`, BEFORE it decides whether to keep, refresh or REPLACE
# (delete) the volume's contents. Replacing destroys unpushed work, so only one
# conclusion may do it, and an unreadable origin must never look like a
# different one (an empty read can mean only that: git run as root over a checkout the
# repo user owns refuses with "dubious ownership" and prints nothing, which must
# not be taken for "another repository").
#
#   state       meaning                                      action
#   MATCH       the origin read is the requested repository  refresh
#   MISMATCH    TWO reads agree on a different repository    replace
#   UNREADABLE  an empty or failed read, or two reads that   refuse (the boot
#               disagree (no origin, a corrupt .git, a       fails, naming the
#               glitch): nothing is known                    directory; nothing
#                                                            is touched)
#
# The first read decides MATCH or UNREADABLE at once. A first read that differs
# is only a MISMATCH once a second, separate read says the same thing, so a
# transient read is never a rename. Every read runs as the repo user like every
# other git call here, with `safe.directory` set for this one directory (the
# volume's owner may not be the process's).
repo_origin_read() {
  sudo -u "$CFG_REPO_USER" -H git -c "safe.directory=$CFG_REPO_DIR" -C "$CFG_REPO_DIR" \
    config --get remote.origin.url 2>/dev/null || true
}

# repo_origin_classify FIRST SECOND -- MATCH | MISMATCH | UNREADABLE for two
# reads of the origin ("" = nothing came back) against CFG_REPO_URL. Pure: the
# table in the header, pinned by repo-origin.test.ts.
repo_origin_classify() {
  local want first second
  [ -n "$1" ] || { echo UNREADABLE; return 0; }
  want="$(normalise_repo_url "$CFG_REPO_URL")"
  first="$(normalise_repo_url "$1")"
  [ "$first" != "$want" ] || { echo MATCH; return 0; }
  [ -n "${2:-}" ] || { echo UNREADABLE; return 0; }
  second="$(normalise_repo_url "$2")"
  if [ "$second" = "$want" ]; then echo MATCH
  elif [ "$second" = "$first" ]; then echo MISMATCH
  else echo UNREADABLE
  fi
}

repo_origin_state() {
  local first second=""
  first="$(repo_origin_read)"
  if [ -n "$first" ] && [ "$(normalise_repo_url "$first")" != "$(normalise_repo_url "$CFG_REPO_URL")" ]; then
    second="$(repo_origin_read)"
  fi
  repo_origin_classify "$first" "$second"
}

# repo_origin_action STATE -- what the entrypoint does about it.
repo_origin_action() {
  case "$1" in
    MATCH) echo refresh ;;
    MISMATCH) echo replace ;;
    *) echo refuse ;;
  esac
}

# A preserved volume can hold ANOTHER repository's checkout (a member volume
# copied from a v1 project that once served a different repo, or a fleet
# entry whose url moved). Never pull on top of it: the existing checkout is
# REMOVED and the requested repo cloned fresh in its place.
#
# What removing it GIVES UP: a replacement DESTROYS anything in the old
# checkout that was never pushed. It is not parked in an archive directory,
# because a parked copy would sit untracked INSIDE the newly cloned repo's own
# working tree (as large as the repository, most of it node_modules): it would
# pollute `git status`, `git add -A` would try to commit copies of the repo, and
# tools that scan the tree could run out of memory. What it would protect is
# thin: the checkout is a clone of a remote that still exists, so only
# unpushed work is at risk.
clone_replacement_repo() {
  # Deleting needs the machine's one conclusion that allows it, and a real
  # directory to delete in.
  [ "${1:-}" = MISMATCH ] || fatal "clone_replacement_repo is only for a confirmed MISMATCH (called with '${1:-}'); nothing was removed"
  case "$CFG_REPO_DIR" in "" | /) fatal "refusing to empty '$CFG_REPO_DIR'" ;; esac
  # The repo dir is a volume mount point, so empty it in place and clone into
  # it exactly as the first-boot path does.
  find "$CFG_REPO_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_REPO_DIR"
  # `|| fatal` for the same reason the first-boot clone below has one, and
  # with more force: the volume has ALREADY been emptied by the time this
  # runs, so a bare abort under `set -e` would end the boot with no line
  # saying the checkout is gone and the clone is what failed.
  git_clone_as_user "$CFG_REPO_URL" "$CFG_REPO_DIR" "$CFG_REPO_BRANCH" ||
    fatal "clone of $CFG_REPO_URL (branch $CFG_REPO_BRANCH) failed after removing the replaced checkout; the repo volume is now empty and the next boot will clone it fresh"
  log "replaced the foreign checkout in $CFG_REPO_DIR"
}

# A matching checkout follows the manifest's branch: a clean checkout on an
# older commit (or another branch) is moved to origin/<branch>; tracked local
# changes leave it where it is.
refresh_repo_branch() {
  local remote head
  git_set_credential "$CFG_REPO_DIR"
  # A persisted checkout is already usable. Do not let a GitHub/network stall
  # hold the container before its readiness marker; factory-sync remains the
  # explicit update path when the remote is unavailable during boot.
  if ! timeout 30s sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" fetch --quiet origin "$CFG_REPO_BRANCH"; then
    log "pull skipped (could not fetch origin/$CFG_REPO_BRANCH within 30s)"
    return 0
  fi
  remote="$(sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" rev-parse "origin/$CFG_REPO_BRANCH")"
  head="$(sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" rev-parse HEAD)"
  [ "$head" = "$remote" ] && return 0
  if ! sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" diff --quiet ||
     ! sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" diff --cached --quiet; then
    log "pull skipped (tracked local changes prevent advancing to origin/$CFG_REPO_BRANCH)"
    return 0
  fi
  sudo -u "$CFG_REPO_USER" git -C "$CFG_REPO_DIR" checkout -B "$CFG_REPO_BRANCH" "$remote"
  log "updated checkout to origin/$CFG_REPO_BRANCH"
}

clone_repo() {
  mkdir -p "$(dirname "$CFG_REPO_DIR")"
  local origin_state=MATCH
  if [ -d "$CFG_REPO_DIR/.git" ] && [ -n "$CFG_REPO_URL" ]; then
    origin_state="$(repo_origin_state)"
  fi
  if [ "$(repo_origin_action "$origin_state")" = refuse ]; then
    fatal "the origin of the checkout in $CFG_REPO_DIR could not be read (git answered nothing, or twice differently), so it is neither kept nor replaced and nothing was touched; the requested repository is $CFG_REPO_URL. Check that the directory is a git checkout with an origin remote and that $CFG_REPO_USER can read it, then provision again"
  elif [ "$(repo_origin_action "$origin_state")" = replace ]; then
    log "repository origin differs from the requested repo; replacing the checkout"
    clone_replacement_repo "$origin_state"
  elif [ ! -d "$CFG_REPO_DIR/.git" ]; then
    [ -n "$CFG_REPO_URL" ] || fatal "no clone URL: REPO_URL is unset and the manifest has no repo.url"
    log "cloning $CFG_REPO_URL into $CFG_REPO_DIR (branch $CFG_REPO_BRANCH)"
    # The volume may pre-exist as an empty directory owned by root.
    mkdir -p "$CFG_REPO_DIR"; chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_REPO_DIR"
    # `--branch repo.defaultBranch`: a manifest naming a branch the repo does
    # not have is a config error, and failing here names it; a clone that
    # took whatever HEAD was would leave `factory-sync` fetching a branch that
    # was never checked out.
    git_clone_as_user "$CFG_REPO_URL" "$CFG_REPO_DIR" "$CFG_REPO_BRANCH" || fatal "clone of $CFG_REPO_URL (branch $CFG_REPO_BRANCH) failed"
  elif [ -e "$CFG_REPO_DIR/.git/hq-keep-checkout" ]; then
    # `hq container checkpoint` leaves this in the clone it copies: the boot after it (the
    # container it stopped, or one restored from it) keeps the branch and commit the checkpoint
    # holds, once. Later boots refresh as usual.
    rm -f "$CFG_REPO_DIR/.git/hq-keep-checkout"
    log "repository present; kept as its checkpoint left it"
  else
    log "repository present; refreshing to origin/$CFG_REPO_BRANCH"
    refresh_repo_branch
  fi
  git_set_credential "$CFG_REPO_DIR"
}

# ── workspace repos (repos the pod holds only as workspace clones) ────────────────────────
# A fleet entry with `devcontainer: false` gets no container of its own: it
# is a CLONE on the pod's shared `workspace-data` volume, at
# /workspace/<name>, visible in every member. The pod record lists them as
# `repos[] | select(.kind == "workspace")`; this runs in every member (role
# `repo`) under ONE flock, because every member boots at once against the
# same volume.
#
# The clone goes through git_clone_as_user, so the credential is the same
# 0600 store file the repo clone uses: the token is never in argv and never
# in a hook's environment (rule 6). Sync is `git pull --ff-only` (a branch
# ref) or `fetch + checkout --detach` (a 40-hex ref, only on a clean tree);
# NEVER `reset --hard` -- the hand-written script this replaces threw local
# commits away. A failure is a WARNING naming the entry; the member boots.
factory_workspace_entries() { # -> name<TAB>path<TAB>url<TAB>ref, one per workspace
  local q='.repos[]? | select(.kind == "workspace") | [.name, (.path // ($ws + "/" + .name)), (.url // ("https://github.com/" + .slug)), (.fleet.ref // "")] | @tsv'
  jq -r --arg ws "$FACTORY_WORKSPACES_DIR" "$q" "$CFG_POD_FILE"
}

is_sha40() { case "$1" in *[!0-9a-f]*|"") return 1 ;; esac; [ "${#1}" -eq 40 ]; }

git_tree_clean() { [ -z "$(sudo -u "$CFG_REPO_USER" git -C "$1" status --porcelain 2>/dev/null)" ]; }

# sync_workspace NAME PATH URL REF -- one entry; returns 1 on failure (the
# caller warns). REF is a branch (default HEAD when empty) or a 40-hex sha.
sync_workspace() {
  local name="$1" dir="$2" url="$3" ref="$4"
  if [ ! -d "$dir/.git" ]; then
    mkdir -p "$dir"; chown "$CFG_REPO_USER:$CFG_REPO_USER" "$dir"
    if is_sha40 "$ref"; then
      git_clone_as_user "$url" "$dir" || return 1
      sudo -u "$CFG_REPO_USER" git -C "$dir" cat-file -e "$ref^{commit}" 2>/dev/null \
        || sudo -u "$CFG_REPO_USER" git -C "$dir" fetch origin "$ref" || return 1
      sudo -u "$CFG_REPO_USER" git -C "$dir" checkout --detach -q "$ref" || return 1
    else
      git_clone_as_user "$url" "$dir" "$ref" || return 1
    fi
    log "workspace $name: cloned $url (${ref:-HEAD}) into $dir"
  elif is_sha40 "$ref"; then
    if git_tree_clean "$dir"; then
      sudo -u "$CFG_REPO_USER" git -C "$dir" cat-file -e "$ref^{commit}" 2>/dev/null \
        || sudo -u "$CFG_REPO_USER" git -C "$dir" fetch origin "$ref" || return 1
      sudo -u "$CFG_REPO_USER" git -C "$dir" checkout --detach -q "$ref" || return 1
      log "workspace $name: at $ref"
    else
      warn "workspace $name: local changes in $dir; not moving it to $ref"
    fi
  else
    if sudo -u "$CFG_REPO_USER" git -C "$dir" pull --ff-only -q; then
      log "workspace $name: fast-forwarded"
    else
      warn "workspace $name: cannot fast-forward $dir (local commits or changes); left as is"
    fi
  fi
  git_set_credential "$dir"
}

# The shared root and its lock, whatever the fleet holds: the workspace
# clones, the sibling mount points and the root's tool-server file live here. The
# lock file is the developer's too: factory-sync takes the same lock from an
# ssh shell. Non-recursive chown — the sibling mount points under it are
# other members' volumes.
ensure_workspaces_root() {
  local root="$FACTORY_WORKSPACES_DIR"
  mkdir -p "$root"
  touch "$root/.factory.lock"
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$root" "$root/.factory.lock"
}

clone_workspaces() {
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  local root="$FACTORY_WORKSPACES_DIR" n
  ensure_workspaces_root
  n="$(jq -r '[.repos[]? | select(.kind == "workspace")] | length' "$CFG_POD_FILE" 2>/dev/null || echo 0)"
  [ "$n" -gt 0 ] || { log "no workspace repos in the pod"; return 0; }
  log "syncing $n workspace repo(s) under $root"
  (
    if ! flock -w 300 9; then
      warn "another member holds $root/.factory.lock (300s); workspace sync skipped this boot"
      exit 0
    fi
    while IFS=$'\t' read -r name dir url ref; do
      [ -n "$name" ] || continue
      sync_workspace "$name" "$dir" "$url" "$ref" \
        || warn "workspace $name ($url @ ${ref:-HEAD}) failed; the member boots without it, factory-sync retries"
    done < <(factory_workspace_entries)
  ) 9>>"$root/.factory.lock"
}

# ── the shared root ─────────
# `/workspace` is where the pod's repositories sit side by side: every
# sibling is a directory here. The agent rules and skills are NOT the pod's to
# write: the HQ (the one that holds factory.yml) commits them
# (AGENTS.md, .agents/skills, .claude/settings.json), so an agent works the
# same on a laptop and in a pod. The one agent file the pod still seeds at the
# root is `.mcp.json` (only under `coordination:`: the gateway server, which
# lives HERE and in no repository -- a pod's repos carry nothing of the pod),
# plus the `agents.http[]` servers. Under the root's lock: every member boots
# at once against the same volume. The image carries the file as data.
FACTORY_WORKSPACES_TEMPLATES="${FACTORY_WORKSPACES_TEMPLATES:-$FACTORY_ROOT/workspace}"

# What earlier images wrote at the root, by the sha256 of each shipped
# version. A file is removed ONLY when it is byte-identical to one of them (the
# generated AGENTS.md: when it carries the generator's own first line); any
# other is somebody's edit and stays. Every version the factory ever shipped
# for a file belongs in its list (the image no longer carries the bytes).
FACTORY_SHIPPED_ROOT_CLAUDE_MD="cf4352729e940a301f836b292464051d5847c85b26fed05ff8d33284e4d590ed fc9d998abee9eec76a42920b973f3ba8b8e9169cfc804f7870cd59ebf23bfeca 1e009dfdebbce8b460b734a8e6037272ad26c08dc1a484b811a31a8e1a823a41 cb1d1ed0053b0f73bf0710fcdce91936acfe97fc478831379575d7f40dd3230e 344a540e527331235ebf465f5a36c448d8bb08b9f3db17f66374cf02ddabaa96 1ce410336bc8a2be93c3dac0845955e23c79cbc2bcd345eba6919dd25a0811ae e2ab7fc86773d0eb7e36673465159f0875d8cbf40797e040130a6e9fc8b2a89d c24abb4057f6d2e6111ffd134a0bbb78fa9dca9a63691b25bb1cee67f8cbc893 b6251c616d24ed62c5a02bb83a24c0878885c64b9c691304cdfa94249b0e6a51"
FACTORY_SHIPPED_ROOT_SETTINGS="33efad18dabec93c75833f4af5d05cd4c65e566487dab99d9e2a5282e4778cd3 91291a9cd6d704459551ee0c54ca9840e0e85ce7125542ff3b60eb9f41b78da9"
FACTORY_SHIPPED_ROOT_SUBAGENT="c36ec9a787d0cbd50a3e02caf565f816235d88a4f46b497925e043ff83612100"
FACTORY_ROOT_AGENTS_MD_MARKER="<!-- GENERATED by the factory entrypoint from the pod record at every boot"

# retire_root_file FILE SHA256... -- remove FILE when its sha256 is listed;
# otherwise leave it and say so. An absent file is silent.
retire_root_file() {
  local f="$1" sums=" $2 " sum
  [ -e "$f" ] || [ -L "$f" ] || return 0
  if [ -L "$f" ] || [ ! -f "$f" ]; then
    log "  $f is not a file the factory wrote; left alone"
    return 0
  fi
  sum="$(sha256sum "$f" | cut -d' ' -f1)"
  case "$sums" in
    *" $sum "*) rm -f "$f" && log "  removed $f (the factory's own, unedited; the HQ carries the agent rules now)" ;;
    *) log "  $f differs from what the factory wrote; left alone (it is yours)" ;;
  esac
}

# retire_root_agent_files ROOT -- the one-time cleanup of the agent files an
# earlier image seeded at the shared root: the rules (CLAUDE.md and the
# CLAUDE.md.factory-<N> copies beside an edited one), the subagent, the
# settings, the generated AGENTS.md. Idempotent: a second boot finds nothing
# of the factory's and removes nothing.
retire_root_agent_files() {
  local root="$1" f
  retire_root_file "$root/CLAUDE.md" "$FACTORY_SHIPPED_ROOT_CLAUDE_MD"
  for f in "$root"/CLAUDE.md.factory-*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    retire_root_file "$f" "$FACTORY_SHIPPED_ROOT_CLAUDE_MD"
  done
  # The shipped subagent is found by the version header the image put in it
  # (no name is written here); any other subagent is the user's, untouched.
  for f in "$root"/.claude/agents/*.md; do
    [ -f "$f" ] && [ ! -L "$f" ] && grep -q 'factory-workspaces-template:' "$f" || continue
    retire_root_file "$f" "$FACTORY_SHIPPED_ROOT_SUBAGENT"
  done
  retire_root_file "$root/.claude/settings.json" "$FACTORY_SHIPPED_ROOT_SETTINGS"
  f="$root/AGENTS.md"
  if [ -f "$f" ] && [ ! -L "$f" ]; then
    if head -n 1 "$f" | grep -qF -- "$FACTORY_ROOT_AGENTS_MD_MARKER"; then
      rm -f "$f" && log "  removed $f (the factory generated it; the HQ carries the agent rules now)"
    else
      log "  $f does not carry the factory's marker; left alone (it is yours)"
    fi
  fi
  rmdir "$root/.claude/agents" 2>/dev/null || true
}

# ── retired coordination tools ────────────────────────────────────────────────
# CLANKER.NET coordinates through its own gateway (factory-gateway) and nothing
# else. Earlier images wrote other tools' MCP servers and skill links into
# files that outlive an image -- the shared root's volume, the agent's home,
# a single container's repository -- and "written when absent" never took them
# out again. $FACTORY_WORKSPACES_TEMPLATES/retired.json lists them (the list
# is empty when nothing is retired); every boot removes them, and nothing
# else: a user's own servers and links are kept.
FACTORY_RETIRED="${FACTORY_RETIRED:-$FACTORY_WORKSPACES_TEMPLATES/retired.json}"

retired_names() { # KIND (mcpServers|skills) -> one name per line
  jq -r --arg k "$1" '.[$k][]? // empty' "$FACTORY_RETIRED" 2>/dev/null
}

# drop_retired_mcp FILE -- every retired server out of a JSON MCP config, in
# place: the top-level `mcpServers` and, in ~/.claude.json, each project's.
# Ownership and mode are kept (the bytes are rewritten, the inode is not). A
# file that is not JSON, or a symlink, is left as it is.
drop_retired_mcp() {
  local f="$1" names
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  names="$(jq -c '.mcpServers // []' "$FACTORY_RETIRED" 2>/dev/null)" || return 0
  jq -e . "$f" >/dev/null 2>&1 || return 0
  if jq -e --argjson n "$names" '[.. | objects | select(has("mcpServers")) | .mcpServers | objects | keys[] | select(IN($n[]))] | length > 0' "$f" >/dev/null 2>&1; then
    if jq --argjson n "$names" '(.. | objects | select(has("mcpServers")) | .mcpServers | objects) |= with_entries(select(.key | IN($n[]) | not))' "$f" > "$f.factory-tmp"; then
      cat "$f.factory-tmp" > "$f"
      log "  removed retired coordination servers from $f"
    fi
    rm -f "$f.factory-tmp"
  fi
}

# drop_retired_skill_links DIR -- the retired skills' links out of a skills
# directory. Links only: a real directory by that name is someone's own.
drop_retired_skill_links() {
  local d="$1" s
  [ -d "$d" ] || return 0
  for s in $(retired_names skills); do
    if [ -L "$d/$s" ]; then
      rm -f "$d/$s" && log "  removed the retired skill link $d/$s"
    fi
  done
}

# factory_env_value NAME -- the value NAME will hold in this member's agents'
# environment, printed on stdout (never logged): the process environment
# first, then the engine's env file (FACTORY_ENV_FILE, /opt/factory/env),
# then the member's own env file ($CFG_ENV_PATH, last boot's copy when the
# engine's is absent). A pod member's compose `env_file` carries only the
# reserved names, so a secret such as an `agents.http[]` bearer is in the
# FILES and never in this process's environment -- reading only `printenv`
# left every such server unconfigured. The files are PARSED, never sourced
# or eval'd here (this is root): the last `NAME=` line wins, as it would
# for `set -a; .`, and its value is unquoted by the rules both renderers
# write (env.ts quoteEnvValue, this file's sq: '...' with '\'' for a quote).
# Exit 1 when no source holds a non-empty value.
factory_env_value() {
  local name="$1" src v
  case "$name" in ""|[0-9]*|*[!A-Za-z0-9_]*) return 1 ;; esac
  v="$(printenv "$name" 2>/dev/null || true)"
  if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  for src in "${FACTORY_ENV_FILE:-}" "${CFG_ENV_PATH:-}"; do
    [ -n "$src" ] && [ -f "$src" ] && [ -r "$src" ] || continue
    v="$(factory_env_file_value "$src" "$name")" || continue
    if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  done
  return 1
}

# factory_env_file_value FILE NAME -- the last `NAME=` (or `export NAME=`)
# line's value, shell-unquoted without any expansion: '...' literal, "..."
# with \\ \" \$ \` escapes, a bare \X is X. Nothing is executed.
factory_env_file_value() {
  local src="$1" name="$2" line raw="" found=1 out="" q="" c i n
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#export }"
    case "$line" in "$name="*) raw="${line#"$name="}"; found=0 ;; esac
  done < "$src"
  [ "$found" = 0 ] || return 1
  n=${#raw}
  i=0
  while [ "$i" -lt "$n" ]; do
    c="${raw:i:1}"
    if [ "$q" = "'" ]; then
      if [ "$c" = "'" ]; then q=""; else out+="$c"; fi
    elif [ "$q" = '"' ]; then
      if [ "$c" = '"' ]; then
        q=""
      elif [ "$c" = '\' ] && [ $((i + 1)) -lt "$n" ]; then
        case "${raw:i+1:1}" in
          '\'|'"'|'$'|'`') i=$((i + 1)); out+="${raw:i:1}" ;;
          *) out+="$c" ;;
        esac
      else
        out+="$c"
      fi
    else
      case "$c" in
        "'"|'"') q="$c" ;;
        '\') i=$((i + 1)); out+="${raw:i:1}" ;;
        *) out+="$c" ;;
      esac
    fi
    i=$((i + 1))
  done
  printf '%s' "$out"
}

# setup_http_mcp_servers FILE -- the manifest's `agents.http[]` (an HTTP MCP
# server keyed by a secret this member holds) in the agents'
# .mcp.json: each entry is PRESENT exactly when the env var its `bearer`
# names has a value (factory_env_value: the process environment or the
# member's env file), and removed when it does not, so an integration declared with
# an `env.optionalSecrets` name is wired up by seeding the secret. The
# header is spelled as `${NAME}` -- the harness expands it from the process
# environment, so the file never carries a value; with the egress proxy
# swapping that secret, even the environment holds only a per-pod proxy
# token. The engine's own servers (`gateway`, `preview`) are not names the
# schema admits here. Never fatal; the user's other servers are kept.
setup_http_mcp_servers() {
  local file="$1" entry name url bearer value
  [ -n "$file" ] || return 0
  mf_has '.agents.http' || return 0
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    name="$(jq -r '.name' <<<"$entry")"
    url="$(jq -r '.url' <<<"$entry")"
    bearer="$(jq -r '.bearer' <<<"$entry")"
    case "$name" in gateway|preview|""|*[!a-z0-9-]*) warn "agents.http: refusing server name '$name'"; continue ;; esac
    case "$bearer" in ""|*[!A-Za-z0-9_]*) warn "agents.http[$name]: bearer is not an env name"; continue ;; esac
    value="$(factory_env_value "$bearer" || true)"
    if [ -n "$value" ]; then
      case "$url" in https://*) ;; *) warn "agents.http[$name]: url is not https ($url); not configured"; continue ;; esac
      if [ ! -e "$file" ]; then printf '{"mcpServers":{}}\n' > "$file"; fi
      if jq --arg n "$name" --arg url "$url" --arg h "Bearer \${$bearer}" -e '.mcpServers[$n] == {type:"http", url:$url, headers:{Authorization:$h}}' "$file" >/dev/null 2>&1; then
        continue
      fi
      if jq --arg n "$name" --arg url "$url" --arg h "Bearer \${$bearer}" '.mcpServers = ((.mcpServers // {}) + {($n): {type:"http", url:$url, headers:{Authorization:$h}}})' "$file" > "$file.factory-tmp" 2>/dev/null \
         && cat "$file.factory-tmp" > "$file"; then
        log "  MCP server $name ($url) in $file: the credential rides as \${$bearer}"
      else
        warn "could not add the MCP server $name to $file (non-fatal)"
      fi
      rm -f "$file.factory-tmp"
    elif [ -e "$file" ] && jq --arg n "$name" -e '.mcpServers[$n]' "$file" >/dev/null 2>&1; then
      if jq --arg n "$name" 'del(.mcpServers[$n])' "$file" > "$file.factory-tmp" 2>/dev/null && cat "$file.factory-tmp" > "$file"; then
        log "  MCP server $name removed from $file ($bearer is not set)"
      fi
      rm -f "$file.factory-tmp"
    fi
  done <<EOF_HTTP
$(jq -c '.agents.http[]?' "$FACTORY_MANIFEST" 2>/dev/null || true)
EOF_HTTP
}

# factory_repo_header_slug URL -- the lowercased `owner/name` of a GitHub
# repository URL (https://github.com/owner/name[.git]), on stdout; exit 1 for
# anything else (another host, a malformed path, an owner or name outside
# GitHub's alphabet). It is the header's VALUE, derived from the POD RECORD's
# url, the engine's own answer, and never from a file in a checkout.
factory_repo_header_slug() {
  jq -n -r --arg u "$1" '
    ($u | capture("^https://github\\.com/(?<o>[A-Za-z0-9][A-Za-z0-9-]{0,38})/(?<n>[A-Za-z0-9._-]+?)(\\.git)?/?$")) as $m
    | select($m.n != "." and $m.n != ".." and ($m.n | startswith(".") | not))
    | ($m.o + "/" + $m.n) | ascii_downcase' 2>/dev/null | grep .
}

# factory_repo_projects -- `PATH<TAB>owner/name` for every directory a session
# of this member can start a repository's work in, from the pod record: each
# repo at its pod path (`/workspace/<name>`, a container member's checkout
# or a workspace clone) and THIS member's own checkout at its workspaceFolder
# (the same repository as the `/workspace/<name>` mount of it). A repository
# whose url is not GitHub's has no row. Never the shared root itself.
factory_repo_projects() {
  [ -n "${CFG_POD_FILE:-}" ] && [ -r "$CFG_POD_FILE" ] || return 0
  local path url slug member
  member="$(mf '.repo.name')"
  {
    jq -r --arg ws "$FACTORY_WORKSPACES_DIR" '.repos[]? | [(.path // ($ws + "/" + .name)), (.url // ("https://github.com/" + .slug))] | @tsv' "$CFG_POD_FILE"
    jq -r --arg m "$member" --arg d "$CFG_REPO_DIR" '.repos[]? | select(.kind == "container" and .name == $m) | [$d, (.url // ("https://github.com/" + .slug))] | @tsv' "$CFG_POD_FILE"
  } | while IFS=$'\t' read -r path url; do
    case "$path" in /*) ;; *) continue ;; esac
    slug="$(factory_repo_header_slug "$url")" || continue
    printf '%s\t%s\n' "$path" "$slug"
  done | sort -u
}

# setup_claude_repo_http_mcp -- an `agents.http[]` server that names a
# `repositoryHeader` is also written, once per repository of the pod, at
# Claude Code's LOCAL scope (~/.claude.json `projects.<path>.mcpServers`, the
# agent's own private file, never a path of any checkout) with that header set
# to `owner/name`, so the server can default its workspace to the repository
# the agent is working in. Claude resolves the same name local scope first,
# then the shared root's .mcp.json (the entry without the header, which is what
# a session at /workspace itself still gets); a session anywhere under a
# repository's git root matches its project path. The Authorization header stays
# `Bearer ${NAME}`, expanded from the environment, so no value is in the file.
# Present exactly while the bearer has a value; removed (only an entry that is
# this server's -- its url and Authorization -- with an extra header) when it
# does not, when a repository left the pod or the header is no longer
# declared. A pod member only; never fatal.
setup_claude_repo_http_mcp() {
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  mf_has '.agents.http' || return 0
  command -v claude >/dev/null 2>&1 || return 0
  local f="$CFG_HOME/.claude.json" entry name url bearer header value on pairs new cur
  [ ! -L "$f" ] || { warn "$f is a symlink; the per-repository MCP entries are not written"; return 0; }
  pairs="$(factory_repo_projects | jq -n -R '[inputs | split("\t") | select(length == 2)]')" || return 0
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    name="$(jq -r '.name' <<<"$entry")"
    url="$(jq -r '.url' <<<"$entry")"
    bearer="$(jq -r '.bearer' <<<"$entry")"
    header="$(jq -r '.repositoryHeader // empty' <<<"$entry")"
    case "$name" in gateway|preview|""|*[!a-z0-9-]*) continue ;; esac
    case "$bearer" in ""|*[!A-Za-z0-9_]*) continue ;; esac
    case "$url" in https://*) ;; *) continue ;; esac
    case "$header" in
      "") ;;
      [A-Za-z]*) case "$header" in *[!A-Za-z0-9-]*) warn "agents.http[$name]: repositoryHeader '$header' is not a header name"; continue ;; esac ;;
      *) warn "agents.http[$name]: repositoryHeader '$header' is not a header name"; continue ;;
    esac
    value="$(factory_env_value "$bearer" || true)"
    on=false; [ -n "$value" ] && [ -n "$header" ] && on=true
    cur='{}'
    if [ -e "$f" ]; then
      jq -e 'type == "object"' "$CFG_HOME/.claude.json" >/dev/null 2>&1 || { warn "$f is not a JSON object; the per-repository MCP entry $name is not written"; continue; }
      cur="$(cat "$CFG_HOME/.claude.json")"
    elif [ "$on" = false ]; then
      continue
    fi
    new="$(jq <<<"$cur" --arg n "$name" --arg url "$url" --arg b "$bearer" --arg h "$header" --argjson on "$on" --argjson pairs "$pairs" '
      ("Bearer ${" + $b + "}") as $auth
      | def ours: .type == "http" and .url == $url and .headers.Authorization == $auth and ((.headers | length) > 1);
      (if (.projects | type) == "object" then .projects |= with_entries(
        if (.value | type) == "object" and ((.value.mcpServers // null) | type) == "object" and ((.value.mcpServers[$n] // null) | type) == "object" and (.value.mcpServers[$n] | ours)
        then .value.mcpServers |= del(.[$n]) else . end) else . end)
      | if $on then reduce $pairs[] as $q (.; .projects[$q[0]].mcpServers[$n] = {type: "http", url: $url, headers: {Authorization: $auth, ($h): $q[1]}}) else . end' 2>/dev/null)" \
      || { warn "could not compute the per-repository MCP entry $name (non-fatal)"; continue; }
    if [ -e "$CFG_HOME/.claude.json" ] && [ "$(jq -cS . "$CFG_HOME/.claude.json" 2>/dev/null)" = "$(jq -cS . <<<"$new")" ]; then
      continue
    fi
    if [ ! -e "$f" ]; then
      (umask 077; : > "$f") && chown "$CFG_REPO_USER:$CFG_REPO_USER" "$f" 2>/dev/null || true
    fi
    if printf '%s\n' "$new" > "$f"; then
      if [ "$on" = true ]; then
        log "  claude: MCP server $name per repository ($(jq -r 'length' <<<"$pairs") project paths; $header; the credential rides as \${$bearer})"
      else
        log "  claude: per-repository MCP entries for $name removed"
      fi
    else
      warn "could not write the per-repository MCP entry $name to $f (non-fatal)"
    fi
  done <<EOF_HTTP
$(jq -c '.agents.http[]?' "$FACTORY_MANIFEST" 2>/dev/null || true)
EOF_HTTP
}

setup_workspaces_root() {
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  local root="$FACTORY_WORKSPACES_DIR" t="$FACTORY_WORKSPACES_TEMPLATES" f
  [ -d "$t" ] || { warn "no templates at $t; the shared root gets no tool-server file"; return 0; }
  ensure_workspaces_root
  (
    if ! flock -w 300 9; then
      warn "another member holds $root/.factory.lock (300s); the shared root is left as it is this boot"
      exit 0
    fi
    # What earlier images wrote here and nobody edited goes, once.
    retire_root_agent_files "$root"
    # .mcp.json: the gateway server always there under coordination, the
    # retired ones never, the user's own kept.
    drop_retired_mcp "$root/.mcp.json"
    drop_retired_skill_links "$root/.claude/skills"
    if [ "$CFG_COORDINATION" = "yes" ]; then
      if [ ! -e "$root/.mcp.json" ]; then
        cp "$t/mcp.json" "$root/.mcp.json"
      elif jq -e 'type == "object" and ((.mcpServers // {}) | type) == "object" and (.mcpServers.gateway | not)' "$root/.mcp.json" >/dev/null 2>&1; then
        jq --slurpfile tpl "$t/mcp.json" '.mcpServers = ((.mcpServers // {}) + {gateway: $tpl[0].mcpServers.gateway})' "$root/.mcp.json" > "$root/.mcp.json.factory-tmp" \
          && cat "$root/.mcp.json.factory-tmp" > "$root/.mcp.json" && log "  added the gateway server to $root/.mcp.json"
        rm -f "$root/.mcp.json.factory-tmp"
      fi
    fi
    setup_http_mcp_servers "$root/.mcp.json"
    [ -d "$root/.claude" ] && chown -R "$CFG_REPO_USER:$CFG_REPO_USER" "$root/.claude"
    [ -e "$root/.mcp.json" ] && chown -h "$CFG_REPO_USER:$CFG_REPO_USER" "$root/.mcp.json"
    log "shared root ready at $root ($(jq -r '[.repos[]?] | length' "$CFG_POD_FILE") repositories)"
  ) 9>>"$root/.factory.lock"
}

# ── hooks ────────────────────────────────────────────────────────────────────
# A hook is a command string (fatal) or {run, name?, fatal?} (schema `Hook`).
# `factory_hook_field JSON FIELD` prints one of run | name | fatal. Three calls
# rather than one three-line read, because `run` may be a multi-line YAML
# block (`run: |`) and a line-oriented reader would hand the second line to
# `name`.
factory_hook_field() {
  case "$2" in
    run)   jq -r 'if type == "string" then . else .run end' <<< "$1" ;;
    name)  jq -r 'if type == "string" then . else (.name // .run) end' <<< "$1" ;;
    fatal) jq -r 'if type == "string" then "true" else ((if .fatal == null then true else .fatal end) | tostring) end' <<< "$1" ;;
    *)     return 1 ;;
  esac
}

# wait_compose_services -- the containers of the repository's own compose file start beside this one: its
# commands (a migration, a seed) find them answering. Together they have COMPOSE_WAIT seconds; one that does not
# answer is said, and the command that needs it says the rest.
wait_compose_services() {
  local name port end=$((SECONDS + ${COMPOSE_WAIT:-90}))
  while IFS=$'\t' read -r name port; do
    until (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do
      [ "$SECONDS" -lt "$end" ] || { warn "the service $name does not answer on $port yet"; break; }
      sleep 1
    done
  done < <(jq -r '.services.compose // [] | .[] | select(.oneshot | not) | . as $s | .ports[] | [$s.name, (. | tostring)] | @tsv' "$FACTORY_MANIFEST")
}

run_image_entrypoints() {
  [ -r "$FACTORY_IMAGE_RUNS" ] || return 0
  local run
  while IFS= read -r run; do
    log "  image entrypoint: $run"
    sh -c "$run" </dev/null || warn "the image's entrypoint '$run' failed (exit $?)"
  done < <(jq -r '.entrypoints[]' "$FACTORY_IMAGE_RUNS")
}

# run_hooks LIST-EXPR [FILE] -- runs every hook of `hooks.<list>` in order. A fatal
# hook that fails ends the provision (a silently half-provisioned
# container is worse than a refused one); a non-fatal one warns and continues.
run_hooks() {
  local list="$1" from="${2:-$FACTORY_MANIFEST}" n i hook run name fatal rc logf slug identity
  [ -r "$from" ] || return 0
  n="$(jq -r "$list | length" "$from")"
  [ "$n" -gt 0 ] || return 0
  log "running $n hook(s) from $list"
  if ! mkdir -p "$FACTORY_HOOKS_DIR" 2>/dev/null || [ ! -w "$FACTORY_HOOKS_DIR" ]; then
    # Observability, never a reason not to boot: /run is root's in a
    # container; a sourced test runs unprivileged -- and on a live member
    # the directory already EXISTS, root's, so creation alone proves nothing.
    warn "hook report: $FACTORY_HOOKS_DIR is not writable; keeping it under a temporary directory"
    FACTORY_HOOKS_DIR="$(mktemp -d)"
    FACTORY_HOOKS_REPORT="$FACTORY_HOOKS_DIR/hooks.tsv"
  fi
  identity="$(setup_identity)"
  setup_prefix "$identity"
  shell_env_of_setup "$identity"
  for ((i = 0; i < n; i++)); do
    hook="$(jq -c "$list[$i]" "$from")"
    run="$(factory_hook_field "$hook" run)"
    name="$(factory_hook_field "$hook" name)"
    fatal="$(factory_hook_field "$hook" fatal)"
    log "  hook: $name"
    # The hook's output still streams to the container log; the tail of it
    # is kept for the report when the hook fails.
    slug="$(printf '%s' "${2:+image-}${list#.hooks.}-$i" | tr -c 'A-Za-z0-9._-' '_')"
    logf="$FACTORY_HOOKS_DIR/$slug.log"
    # Inside `if`, so `set -e` does not end the script on a failing hook
    # before the status is read (pipefail makes the pipeline's status the
    # hook's; tee never fails on a writable /run).
    rc=0
    if ! as_setup "$run" 2>&1 | tee "$logf"; then rc="${PIPESTATUS[0]}"; fi
    if [ "$rc" -eq 0 ]; then
      rm -f "$logf"
      printf '%s\t%s\tok\t0\n' "${list#.hooks.}" "$name" >> "$FACTORY_HOOKS_REPORT"
      log "  ok:   $name"
    else
      tail -n "$FACTORY_HOOK_LOG_LINES" "$logf" > "$logf.tail" && mv -f "$logf.tail" "$logf"
      printf '%s\t%s\tfailed\t%s\n' "${list#.hooks.}" "$name" "$rc" >> "$FACTORY_HOOKS_REPORT"
      if [ "$fatal" = "true" ]; then
        fatal "hook '$name' failed ($list, exit $rc)"
      fi
      warn "hook '$name' failed (non-fatal, exit $rc; last $FACTORY_HOOK_LOG_LINES lines in $logf)"
    fi
  done
  rm -f "$SETUP_SHELL_ENV"
  # What root left behind is the developer's to change.
  [ "$identity" != root ] || find "$CFG_HOME" "$CFG_REPO_DIR" -xdev -uid 0 -exec chown -h "$CFG_REPO_USER:$CFG_REPO_USER" {} + || true
}

# ── local Postgres (services.postgres) ───────────────────────────────────────
# One cluster INSIDE the container, one per developer. THERE IS NO FALLBACK: if it
# will not start, this script FAILS, and no cloud database stands in for it. A
# container that quietly connects to a shared database is worse than one that
# refuses to boot: a local Postgres iff services.postgres (FATAL on failure).
factory_pg_url() { printf 'postgresql://%s:%s@localhost:%s/%s' "$FACTORY_PG_ROLE" "$FACTORY_PG_PASSWORD" "${CFG_PG_PORT:-5432}" "$1"; }

# The role's password reaches psql on STDIN (a `-c` argument would show it in
# every process listing of the container).
pg_sql() { sudo -u postgres psql -p "${CFG_PG_PORT:-5432}" -tAqX "$@"; }

start_local_postgres() {
  # The cluster's port is the manifest's (default 5432), written before it starts.
  pg_conftool "$FACTORY_PG_MAJOR" main set port "${CFG_PG_PORT:-5432}" >/dev/null 2>&1 || return 1
  service postgresql start >/dev/null 2>&1 || pg_ctlcluster "$FACTORY_PG_MAJOR" main start >/dev/null 2>&1 || return 1
  local _
  for _ in $(seq 1 15); do pg_isready -h localhost -p "${CFG_PG_PORT:-5432}" >/dev/null 2>&1 && break; sleep 1; done
  pg_isready -h localhost -p "${CFG_PG_PORT:-5432}" >/dev/null 2>&1 || return 1
  pg_sql -c "SELECT 1 FROM pg_roles WHERE rolname='$FACTORY_PG_ROLE'" 2>/dev/null | grep -q 1 \
    || printf "CREATE ROLE %s WITH LOGIN PASSWORD '%s' CREATEDB;\n" "$FACTORY_PG_ROLE" "$FACTORY_PG_PASSWORD" | pg_sql >/dev/null 2>&1 || return 1
  local db owner
  for db in $CFG_PG_DATABASES; do
    owner="$(pg_sql -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='$db'" 2>/dev/null || true)"
    if [ -z "$owner" ]; then
      pg_sql -c "CREATE DATABASE $db OWNER $FACTORY_PG_ROLE;" >/dev/null 2>&1 || return 1
    elif [ "$owner" != "$FACTORY_PG_ROLE" ]; then
      # An ADOPTED postgres-data volume: the
      # database exists under another role. Hand it, and everything in
      # it, to ours so migrations keep working without a data copy.
      pg_sql -c "ALTER DATABASE $db OWNER TO $FACTORY_PG_ROLE;" >/dev/null 2>&1 || return 1
      pg_sql -d "$db" -c "REASSIGN OWNED BY \"$owner\" TO $FACTORY_PG_ROLE;" >/dev/null 2>&1 || return 1
      log "  adopted database $db from role $owner"
    fi
  done
  return 0
}

setup_postgres() {
  [ "$CFG_POSTGRES" = "yes" ] || { log "services.postgres absent; no local database"; return 0; }
  if ! start_local_postgres; then
    echo "$TAG FATAL: local Postgres would not start." >&2
    echo "$TAG   this container has no other database -- there is deliberately no" >&2
    echo "$TAG   cloud fallback. Fix the cluster (pg_ctlcluster $FACTORY_PG_MAJOR main start," >&2
    echo "$TAG   check /var/log/postgresql) and re-provision the container." >&2
    exit 1
  fi
  log "local Postgres ready: $CFG_PG_DATABASES"
}

# ── the env file ─────────────────────────────────────────────────────────────
# factory_render_env_file -- prints the file `repo.path/env.file` will hold:
#   1. the identity the engine resolved (FACTORY_*), so a hook can render a
#      hostname without re-deriving it;
#   2. the engine's env file VERBATIM (it is the resolved keyset -- adding a
#      default here would be a second place the keyset is decided);
#   3. `services.postgres.exports` as URLs to the local cluster;
#   4. GATEWAY_WORKSPACE / GATEWAY_ROOT / FACTORY_GATEWAY_LABEL, ONLY
#      under `coordination:` -- `env | grep -c GATEWAY` == 0 without it.
# Values this script adds are single-quoted: legal for `set -a; . file` AND
# for a dotenv reader, which is why there is deliberately no `PATH=...:$PATH`
# line -- the app's own dotenv loader would read that as a literal string.
# `coordinator` is on PATH by a symlink the image bakes (/usr/local/bin/coordinator),
# so nothing here needs to extend PATH.
sq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

factory_render_env_file() {
  echo "# Written by /opt/factory/entrypoint.sh on every container start."
  echo "# Source of truth: factory.yml (env.*) + the host's secrets provider. Do not hand-edit."
  echo "FACTORY_USER=$(sq "$CFG_USER")"
  echo "FACTORY_REPO=$(sq "${FACTORY_REPO:-}")"
  echo "FACTORY_HOSTNAME=$(sq "$CFG_HOSTNAME")"
  echo "FACTORY_ZONE=$(sq "${FACTORY_ZONE:-}")"
  if [ -n "${FACTORY_ENV_FILE:-}" ] && [ -f "$FACTORY_ENV_FILE" ]; then
    echo "# --- from the engine (env.static, env.templated, env.secrets, env.computed, resources.*) ---"
    cat "$FACTORY_ENV_FILE"
    [ -z "$(tail -c1 "$FACTORY_ENV_FILE")" ] || echo
  fi
  if [ "$CFG_POSTGRES" = "yes" ]; then
    echo "# --- services.postgres.exports (container-local cluster) ---"
    jq -r '.services.postgres.exports | to_entries[] | "\(.key)\t\(.value)"' "$FACTORY_MANIFEST" \
      | while IFS=$'\t' read -r name db; do
          echo "$name=$(sq "$(factory_pg_url "$db")")"
        done
  fi
  if [ "$CFG_COORDINATION" = "yes" ]; then
    echo "# --- coordination (gateway) ---"
    echo "GATEWAY_WORKSPACE=$(sq "$CFG_COORD_SPACE")"
    echo "GATEWAY_ROOT=$(sq "$(gateway_root)")"
    # The agent label factory-gateway asks the broker for: the agent is
    # <github login>.<label>. No token is written: the broker mints one per start.
    echo "FACTORY_GATEWAY_LABEL=$(sq "$CFG_COORD_ACTOR_LABEL")"
  fi
}

write_env_file() {
  mkdir -p "$(dirname "$CFG_ENV_PATH")"
  factory_render_env_file > "$CFG_ENV_PATH"
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_ENV_PATH"
  chmod 600 "$CFG_ENV_PATH"
  log "env file written: $CFG_ENV_PATH"
}

# ── coordination (gateway), ONLY under `coordination:` ─────────────────────
# A pod coordinates in ONE gateway workspace, named after the fleet's
# coordination repository (`pod.default`, else the first enabled entry: the
# pod record's `.coordination.space`; its checkout at `.coordination.path`,
# CFG_COORD_REPO), and EVERY repository of the pod is tracked in it
# (track_pod_repos). Push access to any repository of the fleet is what admits
# a person to gateway. The agents reach it through
# `factory-gateway`, which asks the pod's broker for a short-lived gateway
# token as the signed-in developer on every start, so the pod keeps no
# gateway credential on disk. Without a pod record (a single container) the workspace
# is named after the member's own repository. A CONVENIENCE, not a dependency: every failure is a WARNING and
# never an exit -- unlike start_local_postgres. A container whose workspace
# will not configure is a working dev container that cannot coordinate.
factory_mcp_json() {
  jq -n --arg ws "$1" \
    '{mcpServers: {gateway: {command: "factory-gateway", args: ["mcp", "--workspace", $ws]}}}'
}

# gateway_root -- the directory gateway finds repositories in, as
# <root>/<repo name>: the pod's shared root, where every sibling is mounted
# under its name; a single container's own checkout's parent.
gateway_root() {
  if [ "${CFG_POD_ROLE:-}" = "repo" ]; then
    printf '%s' "$FACTORY_WORKSPACES_DIR"
  else
    dirname "$CFG_REPO_DIR"
  fi
}

setup_coordination() {
  command -v factory-gateway >/dev/null 2>&1 \
    || { warn "factory-gateway is not in this image; skipping coordination"; return 1; }
  command -v coordinator >/dev/null 2>&1 \
    || { warn "the coordinator CLI is not in this image; skipping coordination"; return 1; }
  case "$CFG_COORD_ACTOR_LABEL" in
    ""|*[!A-Za-z0-9_-]*) warn "coordination.actorLabel '$CFG_COORD_ACTOR_LABEL' is not a gateway agent label (letters, digits, _ and -)"; return 1 ;;
  esac
  # A pod member writes nothing into its repository: the server is the shared
  # root's (/workspace/.mcp.json, setup_workspaces_root), so no repository of
  # the fleet carries pod configuration. A single container has no shared
  # root, so its checkout gets the file -- when absent, never over the
  # repository's own.
  if [ "${CFG_POD_ROLE:-}" != "repo" ] && [ ! -e "$CFG_REPO_DIR/.mcp.json" ]; then
    factory_mcp_json "$CFG_COORD_SPACE" > "$CFG_REPO_DIR/.mcp.json"
    chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_REPO_DIR/.mcp.json"
  fi
  return 0
}

# track_pod_repos -- register EVERY repository of the pod (container members and
# workspace clones alike, from the pod record) with the pod's gateway
# workspace, so the workspace's manifest lists what is under /workspace and the
# agents' heads are per repository. Idempotent (gateway
# adds or updates), as the developer through the broker, bounded and
# best-effort: the first failure (signed out, broker or server unreachable)
# stops the pass with ONE warning and never fails the boot.
track_pod_repos() {
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  [ -n "${CFG_POD_FILE:-}" ] && [ -r "$CFG_POD_FILE" ] || return 0
  local name url ref n=0 line
  while IFS=$'\t' read -r name url ref; do
    case "$name$url$ref" in
      ""|*[!A-Za-z0-9._/:@+~-]*) continue ;;
    esac
    [ -n "$name" ] && [ -n "$url" ] || continue
    [ -n "$ref" ] || ref="main"
    if as_user "timeout 40 factory-gateway pod add $(printf '%q %q %q' "$name" "$url" "$ref")" >/dev/null 2>&1; then
      n=$((n + 1))
    else
      warn "could not register $name with the gateway workspace $CFG_COORD_SPACE (signed out, or the server is unreachable); the rest are left for the next boot"
      return 1
    fi
  done < <(jq -r '.repos[]? | [.name, (.url // ("https://github.com/" + .slug)), (.fleet.ref // "main")] | @tsv' "$CFG_POD_FILE")
  log "gateway workspace $CFG_COORD_SPACE tracks $n repositories"
  return 0
}

# ── coding agents (agents.*) ─────────────────────────────────────────────────
# Best-effort, per user, never fatal:
#   agents.plugins      `claude plugin install <spec>` for each, after adding
#                       the official marketplace once (it is Claude Code's own
#                       default marketplace, not an adopter's).
#   agents.claude.mcp   slugs only -- the schema carries no URL, and the base
#                       image has no registry of them, so the entrypoint
#                       CANNOT register these itself. They are logged; the
#                       repo's own `.mcp.json` (project scope) or a provision
#                       hook is where the URL lives.
#   agents.codex        the CLI is in the image regardless; `true` just adds
#                       the login hint to the ready banner.
#   agents.antigravity  the Antigravity CLI (`agy`) is in the image regardless;
#                       `true` registers the coordination MCP server (and the
#                       preview browser in a pod) in its user config and adds
#                       the login hint to the ready banner.
setup_agents() {
  local n p
  n="$(jq -r '.agents.plugins | length' "$FACTORY_MANIFEST")"
  if [ "$n" -gt 0 ]; then
    if ! command -v claude >/dev/null 2>&1; then
      warn "agents.plugins declared but the claude CLI is not in this image"
    else
      as_user "claude plugin marketplace add anthropics/claude-plugins-official" >/dev/null 2>&1 || true
      for p in $(jq -r '.agents.plugins[]' "$FACTORY_MANIFEST"); do
        if as_user "claude plugin install '$p' --scope user" >/dev/null 2>&1; then
          log "  plugin installed: $p"
        else
          warn "plugin install failed (non-fatal): $p"
        fi
      done
    fi
  fi
  n="$(jq -r '.agents.claude.mcp | length' "$FACTORY_MANIFEST")"
  if [ "$n" -gt 0 ]; then
    log "agents.claude.mcp declares $(jq -r '.agents.claude.mcp | join(", ")' "$FACTORY_MANIFEST"); the entrypoint has no URL for a slug -- declare them in the repo's .mcp.json or a provision hook"
  fi
  setup_claude_gateway
  setup_claude_preview
  setup_claude_repo_http_mcp
  drop_retired_tools
  [ "$(mf '.agents.codex')" = "true" ] && setup_codex
  [ "$(mf '.agents.antigravity')" = "true" ] && setup_antigravity
  return 0
}

# drop_retired_tools -- this container's own copies of the retired tools: the
# agent's user-scope Claude config, codex's, and the repository's skill links
# and .mcp.json when the factory wrote them (an untracked file). A TRACKED
# .mcp.json naming one is the repository's to fix: warned, never edited.
drop_retired_tools() {
  local s
  drop_retired_mcp "$CFG_HOME/.claude.json"
  drop_retired_skill_links "$CFG_HOME/$FACTORY_CODEX_HOME_REL/skills"
  drop_retired_skill_links "$CFG_HOME/.claude/skills"
  if [ -f "$CFG_REPO_DIR/.mcp.json" ]; then
    if git -C "$CFG_REPO_DIR" ls-files --error-unmatch .mcp.json >/dev/null 2>&1; then
      for s in $(retired_names mcpServers); do
        jq -e --arg s "$s" '.mcpServers[$s]' "$CFG_REPO_DIR/.mcp.json" >/dev/null 2>&1 \
          && warn "the repository's .mcp.json names the retired coordination server '$s': remove it there; the pod coordinates through factory-gateway"
      done
    else
      drop_retired_mcp "$CFG_REPO_DIR/.mcp.json"
    fi
  fi
  for s in $(retired_names skills); do
    if [ -L "$CFG_REPO_DIR/.claude/skills/$s" ] \
      && ! git -C "$CFG_REPO_DIR" ls-files --error-unmatch ".claude/skills/$s" >/dev/null 2>&1; then
      rm -f "$CFG_REPO_DIR/.claude/skills/$s" && log "  removed the retired skill link $CFG_REPO_DIR/.claude/skills/$s"
    fi
  done
  if command -v codex >/dev/null 2>&1; then
    for s in $(retired_names mcpServers); do
      if codex_toml_has "$CFG_HOME/$FACTORY_CODEX_HOME_REL/config.toml" "[mcp_servers.$s]"; then
        as_user "codex mcp remove '$s'" >/dev/null 2>&1 && log "  codex: removed the retired server $s" || warn "codex mcp remove $s failed (non-fatal)"
      fi
    done
  fi
}

# The board's tool server for an agent started by hand, at Claude Code's USER scope, as
# Codex and the Antigravity CLI have it in their user config: the same command for all three
# (`factory-gateway mcp --workspace <space>`). The project file `/workspace/.mcp.json` needs an
# approval Claude Code asks for, and the pod gives none (a settings file that approved every
# repository's servers was the finding the pod closed); a user-scope entry names one server of
# the pod's own and needs none. It is the agent's own file (~/.claude.json), so presence is a
# jq read: an entry that names another workspace is replaced, one that is the same is left.
# The chat runner hands its agents the same server in the protocol's own `mcpServers`.
# Only under coordination; never fatal.
setup_claude_gateway() {
  [ "$CFG_COORDINATION" = "yes" ] || return 0
  command -v claude >/dev/null 2>&1 || return 0
  if jq -e --arg ws "$CFG_COORD_SPACE" '.mcpServers.gateway | (.command == "factory-gateway" and .args == ["mcp", "--workspace", $ws])' "$CFG_HOME/.claude.json" >/dev/null 2>&1; then
    log "  claude: mcp server gateway present"
    return 0
  fi
  if jq -e '.mcpServers.gateway' "$CFG_HOME/.claude.json" >/dev/null 2>&1; then
    as_user "claude mcp remove --scope user gateway" >/dev/null 2>&1 || true
  fi
  if as_user "claude mcp add --scope user gateway -- factory-gateway mcp --workspace '$CFG_COORD_SPACE'" >/dev/null 2>&1; then
    log "  claude: mcp server gateway added"
  else
    warn "claude mcp add gateway failed (non-fatal)"
  fi
}

# The pod's headless browser (factory-preview-mcp) is
# registered at the agent's USER scope, not in a repository's .mcp.json: a
# tracked file stays the repository's own, and every repo of the pod, the shared
# root and every session see the same server. The registration is the
# agent's own file (~/.claude.json), so presence is a jq read, not a CLI health
# check. Pod members only; a failure is a warning.
setup_claude_preview() {
  [ "${CFG_POD_ROLE:-}" = "repo" ] || return 0
  command -v claude >/dev/null 2>&1 || return 0
  if jq -e '.mcpServers.preview' "$CFG_HOME/.claude.json" >/dev/null 2>&1; then
    log "  claude: mcp server preview present"
  elif as_user "claude mcp add --scope user preview -- factory-preview-mcp" >/dev/null 2>&1; then
    log "  claude: mcp server preview added"
  else
    warn "claude mcp add preview failed (non-fatal)"
  fi
}

# ── codex, configured like claude (agents.codex, default true) ──
# Every step through the CLI's own commands or an append-when-absent to the
# user's config, never a rewrite: the coordination MCP server (the same one
# the shared root's .mcp.json names), trust for the repo and the shared root, and
# the workspace-write sandbox.
# Warn-only.
FACTORY_CODEX_HOME_REL=".codex"

codex_toml_has() { # FILE KEY-OR-HEADER -> 0 when a line starts with it
  [ -f "$1" ] && grep -qF -- "$2" "$1"
}

setup_codex() {
  local home="$CFG_HOME/$FACTORY_CODEX_HOME_REL" toml
  if ! command -v codex >/dev/null 2>&1; then
    warn "agents.codex is on but the codex CLI is not in this image"
    return 0
  fi
  toml="$home/config.toml"
  as_user "mkdir -p '$home'" || true
  if [ "$CFG_COORDINATION" = "yes" ]; then
    if as_user "codex mcp get gateway" >/dev/null 2>&1; then
      log "  codex: mcp server gateway present"
    elif as_user "codex mcp add gateway -- factory-gateway mcp --workspace '$CFG_COORD_SPACE'" >/dev/null 2>&1; then
      log "  codex: mcp server gateway added"
    else
      warn "codex mcp add gateway failed (non-fatal)"
    fi
  fi
  # The manifest's agents.http[] servers, each exactly when its bearer has a
  # value (factory_env_value: the process environment or the member's env file).
  local entry name url bearer value
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    name="$(jq -r '.name' <<<"$entry")"
    url="$(jq -r '.url' <<<"$entry")"
    bearer="$(jq -r '.bearer' <<<"$entry")"
    case "$name" in gateway|preview|""|*[!a-z0-9-]*) continue ;; esac
    case "$bearer" in ""|*[!A-Za-z0-9_]*) continue ;; esac
    value="$(factory_env_value "$bearer" || true)"
    if [ -n "$value" ]; then
      if codex_toml_has "$toml" "[mcp_servers.$name]"; then
        log "  codex: mcp server $name present"
      elif as_user "codex mcp add '$name' --url '$url' --bearer-token-env-var '$bearer'" >/dev/null 2>&1; then
        log "  codex: mcp server $name added"
      else
        warn "codex mcp add $name failed (non-fatal)"
      fi
    elif codex_toml_has "$toml" "[mcp_servers.$name]"; then
      as_user "codex mcp remove '$name'" >/dev/null 2>&1 && log "  codex: mcp server $name removed ($bearer is not set)" || true
    fi
  done <<EOF_HTTP
$(jq -c '.agents.http[]?' "$FACTORY_MANIFEST" 2>/dev/null || true)
EOF_HTTP
  if [ "${CFG_POD_ROLE:-}" = "repo" ]; then
    if codex_toml_has "$toml" "[mcp_servers.preview]"; then
      log "  codex: mcp server preview present"
    elif as_user "codex mcp add preview -- factory-preview-mcp" >/dev/null 2>&1; then
      log "  codex: mcp server preview added"
    else
      warn "codex mcp add preview failed (non-fatal)"
    fi
  fi
  # Posture and trust, appended only when the key/header is absent.
  as_user "touch '$toml'" || true
  if ! codex_toml_has "$toml" "sandbox_mode"; then
    as_user "printf '%s\n' 'sandbox_mode = \"workspace-write\"' >> '$toml'" || warn "codex: could not write sandbox_mode"
  fi
  if ! codex_toml_has "$toml" "approval_policy"; then
    as_user "printf '%s\n' 'approval_policy = \"on-request\"' >> '$toml'" || warn "codex: could not write approval_policy"
  fi
  local d
  for d in "$CFG_REPO_DIR" "$FACTORY_WORKSPACES_DIR"; do
    if ! codex_toml_has "$toml" "[projects.\"$d\"]"; then
      as_user "printf '\n[projects.\"%s\"]\ntrust_level = \"trusted\"\n' '$d' >> '$toml'" || warn "codex: could not trust $d"
    fi
  done
  log "codex configured (login once: codex login --device-auth)"
}

# ── antigravity, configured like claude (agents.antigravity, default true) ──
# The Antigravity CLI keeps its MCP servers in `~/.gemini/config/mcp_config.json` and adds one
# with `agy mcp add <name> -- <command> <args>`; presence is a jq read of that file, as for
# Claude Code's. Only the servers the pod gives its agents: the coordination server (the same
# one the shared root's .mcp.json names) and, for a pod member, the preview browser. The
# manifest's agents.http[] servers are not registered here (they are Claude Code's and
# Codex's), and nothing about the CLI's sign-in, permissions or sandbox is set: those stay the
# developer's. Warn-only.
FACTORY_AGY_MCP_REL=".gemini/config/mcp_config.json"

setup_antigravity() {
  local cfg="$CFG_HOME/$FACTORY_AGY_MCP_REL"
  if ! command -v agy >/dev/null 2>&1; then
    warn "agents.antigravity is on but the agy CLI is not in this image"
    return 0
  fi
  if [ "$CFG_COORDINATION" = "yes" ]; then
    if jq -e '.mcpServers.gateway' "$cfg" >/dev/null 2>&1; then
      log "  antigravity: mcp server gateway present"
    elif as_user "agy mcp add gateway -- factory-gateway mcp --workspace '$CFG_COORD_SPACE'" >/dev/null 2>&1; then
      log "  antigravity: mcp server gateway added"
    else
      warn "agy mcp add gateway failed (non-fatal)"
    fi
  fi
  if [ "${CFG_POD_ROLE:-}" = "repo" ]; then
    if jq -e '.mcpServers.preview' "$cfg" >/dev/null 2>&1; then
      log "  antigravity: mcp server preview present"
    elif as_user "agy mcp add preview -- factory-preview-mcp" >/dev/null 2>&1; then
      log "  antigravity: mcp server preview added"
    else
      warn "agy mcp add preview failed (non-fatal)"
    fi
  fi
  log "antigravity configured (login once: agy acp --login)"
}

# ── shell + tmux ─────────────────────────────────────────────────────────────
write_shell_config() {
  cat > "$CFG_HOME/.tmux.conf" << 'TMUXEOF'
set -g mouse on
set -g history-limit 50000
set -g default-terminal "screen-256color"
set -g status-interval 5
setw -g mode-keys vi
set -g base-index 1
set -g renumber-windows on
# A pod member has one session per repo (factory-start): step between them
# without the picker (prefix s) -- Alt+Left/Right, no prefix; prefix Tab
# jumps back to the last one.
bind -n M-Left  switch-client -p
bind -n M-Right switch-client -n
bind Tab switch-client -l
# On a phone: a tap on the session name (status left) opens the picker.
bind -n MouseDown1StatusLeft choose-tree -Zs
TMUXEOF
  # The right of the status bar names the developer and the REPO this
  # container runs (`alice@host`), not the pane title (a
  # container id -- every member of a pod looked the same).
  printf 'set -g status-right " #[bold]%s@%s#[default] %%H:%%M %%d-%%b-%%y"\n' "$CFG_USER" "$(mf '.repo.name')" >> "$CFG_HOME/.tmux.conf"
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_HOME/.tmux.conf"

  # One managed block, rewritten each boot (an append-once block could
  # never change the path it had written). ssh lands in the tmux session
  # factory-start opened: a standalone container's one session, or -- in a
  # pod member -- the `workspaces` session at the shared root,
  # from which every repo of the pod is a session of its own (prefix s).
  # The fallback creates that session when factory-start could not.
  local attach="$CFG_TMUX_SESSION" attach_dir="$CFG_REPO_DIR"
  if [ "$CFG_POD_ROLE" = "repo" ]; then attach="workspaces"; attach_dir="$FACTORY_WORKSPACES_DIR"; fi
  local rc="$CFG_HOME/.bashrc" begin="# >>> factory >>>" end="# <<< factory <<<"
  touch "$rc"
  # The directory exists before any hook or shell looks for it (Debian's own
  # .profile adds it to a login shell's PATH only when it is there).
  mkdir -p "$CFG_HOME/.local/bin"
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$CFG_HOME/.local" "$CFG_HOME/.local/bin"
  sed -i "/^$begin\$/,/^$end\$/d" "$rc"
  cat >> "$rc" << BASHRC
$begin
# Written by /opt/factory/entrypoint.sh: the env file in every login shell,
# and tmux on ssh (the pod root in a member).
if [ -f "$CFG_ENV_PATH" ]; then set -a; . "$CFG_ENV_PATH"; set +a; fi
export FACTORY_MEMBER='$(mf '.repo.name')'
# The machine's proxy and CA (install_machine_egress), when it has them.
$(machine_egress_shell_lines)
# The image pins the Antigravity CLI; its own background updater stays off in every shell.
export AGY_CLI_DISABLE_AUTO_UPDATE=true
# The user's own bin directory: where a hook installs a helper when the user
# has no root (pod.sudo: none), instead of /usr/local/bin.
case ":\$PATH:" in *":\$HOME/.local/bin:"*) ;; *) export PATH="\$HOME/.local/bin:\$PATH" ;; esac
if [ -n "\$SSH_CONNECTION" ] && [ -z "\$TMUX" ]; then
  tmux attach-session -t "$attach" 2>/dev/null || tmux new-session -s "$attach" -c "$attach_dir"
fi
$end
BASHRC
  chown "$CFG_REPO_USER:$CFG_REPO_USER" "$rc"
}

# ── inner Docker (features.innerDocker) ──────────────────────────────────────
# Only under sysbox-runc (the container engine sets `runtime: sysbox-runc` when the host
# has it, else WARNs). The uid_map read is the cheap test: plain runc gives
# the identity map, sysbox maps into a subuid range. Never fatal.
start_inner_docker() {
  [ "$CFG_INNER_DOCKER" = "true" ] || return 0
  if [ "$(awk 'NR==1{print $2}' /proc/self/uid_map 2>/dev/null)" = "0" ]; then
    warn "features.innerDocker is on but this container is not under sysbox-runc; inner dockerd skipped"
    return 0
  fi
  command -v dockerd >/dev/null 2>&1 || { warn "dockerd not in this image; inner Docker unavailable"; return 0; }
  dockerd >/var/log/dockerd.log 2>&1 &
  DOCKERD_PID=$!
  local ok=0 _
  for _ in $(seq 1 20); do
    docker version >/dev/null 2>&1 && { ok=1; break; }
    kill -0 "$DOCKERD_PID" 2>/dev/null || break
    sleep 1
  done
  if [ "$ok" = 1 ]; then log "inner dockerd ready"; else warn "inner dockerd did not start (everything else is fine)"; fi
}

# ── the pod member's namespace watchdog ───────────────────────────
# A member's network namespace is `net`'s. If net's sandbox dies (the
# container was recreated, the daemon restarted it) the member's eth0
# vanishes and nothing it does is reachable any more; the only repair is a
# restart, which compose's `restart: unless-stopped` performs into net's
# CURRENT sandbox. So: every 5s, no eth0 -> end this container. Sent as a
# TERM to the entrypoint (pid 1) so `cleanup` runs, not a bare exit of this
# background loop (which would end nothing).
supervise_pod_namespace() {
  while sleep 5; do
    if ! test -e "$FACTORY_POD_NS_PROBE"; then
      warn "$FACTORY_POD_NS_PROBE is gone: the pod's network namespace died; ending this member so its restart re-joins the pod"
      kill -TERM "$$" 2>/dev/null || true
      exit 1
    fi
  done
}

# ── the pod's net container ───────────────────────────────────────
# factory_read_pod_config -- what main_net needs, from the pod record alone
# (net carries no manifest: it is the base image in front-door mode).
factory_read_pod_config() {
  CFG_POD_FILE="${FACTORY_POD_FILE:-}"
  [ -n "$CFG_POD_FILE" ] || fatal "FACTORY_POD_FILE is unset; the engine mounts the pod record and names it here"
  [ -r "$CFG_POD_FILE" ] || fatal "FACTORY_POD_FILE=$CFG_POD_FILE is not readable"
  jq -e '.v == 2 and .kind == "pod"' "$CFG_POD_FILE" >/dev/null 2>&1 || fatal "$CFG_POD_FILE is not a v2 pod record"
  CFG_PROJECT="$(pf '.project')"
  CFG_USER="$(pf '.user')"
  CFG_TS_HOSTNAME="$(pf '.pod.tailscaleHostname')"
  assert_rendered "pod.tailscaleHostname" "$CFG_TS_HOSTNAME"
  CFG_FRONT_PORT="$(pf_opt '.pod.frontDoor.port')"
  [ -n "$CFG_FRONT_PORT" ] || CFG_FRONT_PORT=22
  CFG_FRONT_TARGET="$(pf '.pod.frontDoor.target')"
  case "$CFG_FRONT_TARGET" in *[!0-9]*|"") fatal "pod.frontDoor.target is '$CFG_FRONT_TARGET', not a member's ssh port" ;; esac
  # What factory-pod-front / factory-pod-select read from the environment.
  export FACTORY_POD_STATE_DIR FACTORY_POD_REQUESTS_DIR FACTORY_POD_FRONT_PORT="$CFG_FRONT_PORT"
}

factory_dump_pod_config() {
  local v
  for v in CFG_POD_FILE CFG_PROJECT CFG_USER CFG_TS_HOSTNAME CFG_FRONT_PORT CFG_FRONT_TARGET; do
    printf '%s=%s\n' "$v" "${!v:-}"
  done
}

# ensure_pod_hostkeys -- the pod's SHARED sshd host keys, minted ONCE into
# the pod-state volume (root 0600 in a 0755 dir). Every member points its
# sshd at these, so the developer sees one host key for the pod.
#
# Two volumes, two directions (review wave): `pod-state` is written by net
# ALONE and mounted read-only in every member -- net never creates a file by
# name in a directory a member's root can write (a member's developer has
# sudo, so a planted symlink would redirect net's `>` anywhere in net's
# mount namespace: the host's Traefik dir, the record, the tailnet state).
# `pod-requests` (1777) is where a member drops a select request; net only
# READS a regular file there and unlinks it. Note the keys stay readable by
# a member's sudo through the :ro mount -- the boundary is the pod's
# one-developer trust domain, not the modes (docs/byoc.md, limits).
# Never fatal: a member without keys refuses to start, and says so.
ensure_pod_hostkeys() {
  local d="$FACTORY_POD_STATE_DIR/hostkeys" t
  mkdir -p "$FACTORY_POD_STATE_DIR" "$d" "$FACTORY_POD_REQUESTS_DIR"
  chmod 755 "$FACTORY_POD_STATE_DIR"
  chmod 1777 "$FACTORY_POD_REQUESTS_DIR"
  chmod 755 "$d"
  for t in ed25519 rsa; do
    if [ ! -s "$d/ssh_host_${t}_key" ]; then
      rm -f "$d/ssh_host_${t}_key" "$d/ssh_host_${t}_key.pub"
      if ssh-keygen -q -t "$t" -N "" -C "pod $CFG_PROJECT" -f "$d/ssh_host_${t}_key" >/dev/null 2>&1; then
        log "minted the pod's $t host key"
      else
        warn "could not mint the pod's $t host key in $d; members cannot start their sshd until it exists"
        continue
      fi
    fi
    chmod 600 "$d/ssh_host_${t}_key"
    [ ! -f "$d/ssh_host_${t}_key.pub" ] || chmod 644 "$d/ssh_host_${t}_key.pub"
  done
}

# apply_front_door -- `:22` on the tailnet interface -> the selected member's
# sshd port (factory-pod-front; a kernel REDIRECT, so mosh keeps working).
# A failure is a warning: every member stays reachable on its own port.
apply_front_door() {
  if factory-pod-front "$CFG_FRONT_TARGET"; then
    log "front door: :$CFG_FRONT_PORT -> :$CFG_FRONT_TARGET"
  else
    warn "front door not applied (:$CFG_FRONT_PORT -> :$CFG_FRONT_TARGET); members answer on their own ports; a select retries it"
  fi
}

# recover_selection -- settle a switch a crash left open, BEFORE the front door
# is applied: `factory-pod-select --recover` finishes it (only its record write
# was missing) or puts the apex file back to what the record says, and makes the
# apex file follow the record either way. The record may have moved, so the
# front door target is read again. Warn-only, like everything after the host
# keys: a failure leaves the record's own choice in force.
recover_selection() {
  local out rc=0 t
  out="$(FACTORY_POD_LOCK_WAIT="${FACTORY_SELECT_RECOVER_WAIT:-20}" factory-pod-select --recover 2>&1)" || rc=$?
  [ -z "$out" ] || log "$out"
  [ "$rc" -eq 0 ] || warn "selection recovery ended with $rc; the record's choice stays in force"
  t="$(pf_opt '.pod.frontDoor.target' 2>/dev/null || true)"
  case "$t" in '' | *[!0-9]*) ;; *) CFG_FRONT_TARGET="$t" ;; esac
  return 0
}

# pod_select_next -- the OLDEST request file waiting, or nothing. One file per
# request, `select.<id>.request` (<id> = a nanosecond timestamp then the
# requester's pid, so name order is the order they were asked), plus the single
# slot `select.request` an older member writes. A regular file only: a symlink,
# a directory or a fifo is never read.
pod_select_next() {
  local f
  for f in "$FACTORY_POD_REQUESTS_DIR"/select.[0-9]*.request "$FACTORY_POD_REQUESTS_DIR/select.request"; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      printf '%s\n' "$f"
      return 0
    fi
  done
  return 0
}

# pod_select_serve REQUEST-FILE -- answer one request: read it (after renaming
# it away, so a request landing meanwhile is never deleted unread), apply it,
# and write ITS answer: select.results/<id>.json (this requester's own), and the
# single select.result an older member reads. Returns 1 only when the request
# could not even be claimed.
pod_select_serve() {
  local req="$1" busy id name at out rc left tmp resdir="$FACTORY_POD_STATE_DIR/select.results"
  busy="$req.busy.$$"
  mv -f "$req" "$busy" 2>/dev/null || return 1
  id="$(jq -r '.id // empty' "$busy" 2>/dev/null || true)"
  name="$(jq -r '.name // empty' "$busy" 2>/dev/null || true)"
  at="$(jq -r '.requestedAt // empty' "$busy" 2>/dev/null || true)"
  rm -f "$busy"
  left=$(( $( { [ -n "$at" ] && date -d "$at" +%s; } 2>/dev/null || date +%s ) + ${FACTORY_SELECT_WAIT:-30} - 2 - $(date +%s) ))
  if [ -z "$name" ]; then
    out="select request without a name"; rc=2
  elif [ "$left" -le 0 ]; then
    out="stale select request for $name (the requester gave up before the pod lock was free)"; rc=2
    warn "$out"
  else
    log "select request: $name (lock wait up to ${left}s)"
    # `|| rc=$?`, not a bare `; rc=$?`: under `set -e` a failing
    # substitution in an assignment would end the loop -- and net.
    rc=0
    out="$(FACTORY_POD_LOCK_WAIT="$left" factory-pod-select "$name" 2>&1)" || rc=$?
  fi
  if tmp="$(mktemp -p "$FACTORY_POD_STATE_DIR" .select.result.XXXXXX 2>/dev/null)" \
    && jq -n --arg id "$id" --arg name "$name" --arg out "$out" --argjson rc "$rc" \
      --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      '{id: $id, name: $name, ok: ($rc == 0), code: $rc, message: $out, appliedAt: $at}' \
      > "$tmp" && chmod 644 "$tmp"; then
    case "$id" in
      '' | *[!A-Za-z0-9._-]* | .*) ;;
      *) if [ "${#id}" -le 80 ] && cp "$tmp" "$resdir/.$id.tmp" 2>/dev/null; then
           mv -f "$resdir/.$id.tmp" "$resdir/$id.json" 2>/dev/null || rm -f "$resdir/.$id.tmp"
         fi ;;
    esac
    mv -f "$tmp" "$FACTORY_POD_STATE_DIR/select.result" || { rm -f "$tmp"; warn "could not write select.result; an older requester times out"; }
  else
    rm -f "${tmp:-}" 2>/dev/null || true
    warn "could not write the answer to request $id; the requester times out"
  fi
  log "select result ($rc): $out"
  return 0
}

# pod_select_loop -- the in-host switch. A member's `factory-select NAME` drops
# its own pod-requests/select.<id>.request; this loop (poll, 1s -- no inotify
# dependency) applies the requests ONE AT A TIME, oldest first, through
# factory-pod-select under the pod flock, and answers each in its own
# pod-state/select.results/<id>.json carrying the request's id (and, for an
# older member that waits on the single slot, pod-state/select.result). It
# announces the queue by writing pod-state/select.protocol = 2 first, which is
# what tells a member's factory-select to use it. Never returns; every iteration
# survives any failure of the applier.
#
# The applier's wait for the pod flock is bounded by the REQUESTER's
# remaining patience (FACTORY_SELECT_WAIT, the same default factory-select
# uses, minus a margin): a switch is never applied minutes after its
# requester gave up (a provision or fleet-sync holds the lock that long),
# and a request older than that window is answered "stale" without running
# the applier at all. A request is a regular file (never a symlink) and
# is renamed before it is read. Answers are written through mktemp in the
# root-only state dir and pruned after an hour.
# ssh_guard_refresh -- a member added to the record after net booted (a fleet
# sync, an on-demand start) has an sshd port the boot's guard did not name:
# re-write the guard (factory-pod-front --guard) when the record's set of ssh
# ports is not the one last applied. A failure removes the front-door marker
# (the pod is unhealthy until the guard is written) and retries next time.
ssh_guard_refresh() {
  local want
  want="$(jq -r '[.repos[]? | select(.kind == "container") | .sshPort] | sort | map(tostring) | join(",")' "$CFG_POD_FILE" 2>/dev/null || true)"
  [ "$want" != "${SSH_GUARD_PORTS-unset}" ] || return 0
  if factory-pod-front --guard >/dev/null 2>&1; then
    SSH_GUARD_PORTS="$want"
  else
    # The new member's ssh port is open to the pod's networks until this
    # succeeds; say so on every try, and the marker keeps the healthcheck honest.
    rm -f "$FACTORY_POD_STATE_DIR/front-door.applied"
    warn "the ssh guard could not be refreshed for the pod's ssh ports ($want); the front door is marked unapplied until it is"
  fi
  return 0
}

pod_select_loop() {
  local req tick=0 resdir="$FACTORY_POD_STATE_DIR/select.results"
  mkdir -p "$resdir" 2>/dev/null && chmod 755 "$resdir" 2>/dev/null || true
  # Claims a crashed loop left half-way are not requests any more.
  rm -f "$FACTORY_POD_REQUESTS_DIR"/select.*.busy.* 2>/dev/null || true
  if printf '2\n' > "$FACTORY_POD_STATE_DIR/.select.protocol.tmp" 2>/dev/null; then
    mv -f "$FACTORY_POD_STATE_DIR/.select.protocol.tmp" "$FACTORY_POD_STATE_DIR/select.protocol" 2>/dev/null || true
  fi
  while :; do
    req="$(pod_select_next)"
    if [ -n "$req" ]; then
      pod_select_serve "$req" || sleep 1
      continue
    fi
    tick=$((tick + 1))
    if [ $((tick % 30)) -eq 0 ]; then
      ssh_guard_refresh
    fi
    if [ $((tick % 60)) -eq 0 ]; then
      find "$resdir" -type f -mmin +60 -delete 2>/dev/null || true
    fi
    sleep 1
  done
}

# The engine's verify (`bootstrapProbeScript`, container/verify.ts) waits for
# these markers before it probes the app: compose returns as soon as the
# process starts, while the clone, the lifecycle hooks (a cold install) and
# factory-start run synchronously below. Per container (`/run` is not
# shared), removed first thing on every boot. A member writes them; `net`
# (main_net) runs no hooks and writes none.
#
# The bootstrap machine, one word per file, each moved ABSENT -> its word once
# (state_move refuses a second write in the same boot):
#
#   state      files present                    meaning
#   BOOTING    none                             the boot is still running
#   BOOTED     booted, bootstrap.ready          finished; factory-start FAILED
#   HEALTHY    healthy, booted, bootstrap.ready finished; every window is up
#
#   event             BOOTING   BOOTED    HEALTHY
#   boot_ok           HEALTHY   refused   refused
#   boot_failed       BOOTED    refused   refused
#   next boot         BOOTING   BOOTING   BOOTING   (main() removes all three first)
#
# Both finished states are final for the boot; BOOTING always ends in one of
# them or in the container's exit.
# mark_bootstrap_word FILE WORD -- one marker, once. Never fatal: a marker that
# cannot be written is a boot that looks unfinished, and verify says so.
mark_bootstrap_word() {
  state_lib_load
  if state_move "$1" - "$2" && chmod 644 "$1"; then return 0; fi
  warn "could not write the bootstrap marker $1"
  return 0
}
# mark_bootstrap STATUS -- STATUS is factory-start's: `ok` or `failed`.
mark_bootstrap() {
  mkdir -p "$FACTORY_BOOTSTRAP_DIR"
  if [ "$1" = ok ]; then
    mark_bootstrap_word "$FACTORY_BOOTSTRAP_HEALTHY" healthy
  fi
  mark_bootstrap_word "$FACTORY_BOOTSTRAP_BOOTED" booted
  mark_bootstrap_word "$FACTORY_BOOTSTRAP_READY" ready
  log "bootstrap complete ($1): $FACTORY_BOOTSTRAP_DIR/{$([ "$1" = ok ] && echo 'healthy,')booted,bootstrap.ready}"
}

# state_lib_load -- source images/lib/state.sh once.
state_lib_load() {
  if ! command -v state_move >/dev/null 2>&1; then
    # shellcheck disable=SC1090
    . "${FACTORY_STATE_LIB:-/usr/local/lib/factory/state.sh}"
  fi
}

# write_factory_start_status STATUS OUTPUT -- STATUS is "ok" or "failed"
# (factory-start's own exit code), OUTPUT its stdout+stderr (which windows
# it started/relaunched, or the error). Read by container/verify.ts's
# memberHealthProbeScript when a member's health path never answers 200.
write_factory_start_status() {
  local status="$1" out="$2"
  mkdir -p "$(dirname "$FACTORY_START_STATUS")"
  { echo "status=$status"; printf '%s\n' "$out"; } > "$FACTORY_START_STATUS"
  chmod 644 "$FACTORY_START_STATUS"
}

# start_connections_watch -- the pod's CONNECTED credentials, live
# (agents.http[].connect): factory-pod-connections --watch
# long-polls the developer's connections through the pod's broker and
# rewrites the egress proxy's value files, then reloads the proxy -- no
# member restarts. Started only when the engine wrote a map with at least
# one server AND gave net the broker capability (net.env); supervised (a
# crashed loop restarts after 5s). Never fatal.
FACTORY_CONNECT_MAP="${FACTORY_CONNECT_MAP:-${FACTORY_POD_HOST_DIR:-/opt/factory/pod/host}/_egress/connect.json}"
supervise_connections() {
  local rc
  while :; do
    rc=0
    factory-pod-connections --watch || rc=$?
    warn "factory-pod-connections ended (rc $rc); restarting in 5s"
    sleep 5
  done
}
start_connections_watch() {
  local map
  if [ -z "${FACTORY_BROKER_URL:-}" ] || [ -z "${FACTORY_BROKER_SECRET:-}" ]; then
    return 0
  fi
  map="$(cat "$FACTORY_CONNECT_MAP" 2>/dev/null || true)"
  if ! jq -e '(.servers // []) | length > 0' <<<"$map" >/dev/null 2>&1; then
    return 0
  fi
  supervise_connections &
  CONNECTIONS_PID=$!
  log "connections: keeping $(jq -r '[.servers[].bearer] | join(", ")' <<<"$map" 2>/dev/null || true) live in the egress proxy"
}

# main_net -- the pod's pause container. Order matters and is golden-pinned:
# after ensure_pod_hostkeys NOTHING here may `fatal`, `exit` or `wait` --
# the members' network namespace is this process's, and it ends when this
# process does. The tailnet join is warn-only, the front door is warn-only,
# the loop swallows every applier failure, and the TERM trap is the only exit.
main_net() {
  factory_read_pod_config
  # The front-door marker is per BOOT: iptables state lives in this
  # container's namespace and is gone when net is recreated or restarted,
  # while the pod-state volume persists -- the healthcheck must wait for
  # THIS boot's front door, not last boot's file.
  rm -f "$FACTORY_POD_STATE_DIR/front-door.applied"
  log "starting pod network for $CFG_USER (device $CFG_TS_HOSTNAME, project $CFG_PROJECT)"

  # Before anything below starts: under FACTORY_SUDO=narrow the daemons run
  # under the infra group the lockdown exempts.
  factory_infra_decide
  start_tailscale_net
  supervise_tailscale &
  TAILSCALE_WATCHDOG_PID=$!

  ensure_pod_hostkeys
  recover_selection
  # The chain BEFORE the front door: factory-pod-front reads it back and
  # refuses its marker without it, so a pod whose egress is not closed never
  # becomes healthy. A failure here is a refused marker, not an exit (nothing
  # after the host keys may end the process).
  apply_egress_lockdown || warn "the egress chain was not written; the front door will refuse its marker and this pod will not become healthy"
  apply_front_door
  # `net` resolves through the proxy too (compose `dns:`), so its own HTTPS to
  # an allowed host is re-signed with the proxy's CA: trust it once, here, in
  # the system store, so every tool in net verifies (the engine's pod host dir
  # carries the file). Warn-only: nothing after the host keys may be fatal.
  local egress_ca="${FACTORY_POD_HOST_DIR:-/opt/factory/pod/host}/_egress/ca.crt"
  if [ -n "${FACTORY_EGRESS_PROXY_IP:-}" ] && [ -s "$egress_ca" ]; then
    trust_egress_ca "$egress_ca" \
      && log "egress proxy CA trusted in net" \
      || warn "the egress proxy's CA could not be trusted in net; HTTPS from net to a proxied host will fail verification"
  fi
  start_connections_watch

  cleanup_net() {
    log "pod network shutting down"
    kill "${CONNECTIONS_PID:-}" 2>/dev/null || true
    kill "${TAILSCALE_WATCHDOG_PID:-}" 2>/dev/null || true
    kill "${TAILSCALED_PID:-}" 2>/dev/null || true
    exit 0
  }
  trap cleanup_net SIGTERM SIGINT

  echo ""
  echo "======================================================"
  echo " factory pod network ready"
  echo "======================================================"
  echo " user       : $CFG_USER"
  echo " device     : $CFG_TS_HOSTNAME"
  echo " front door : :$CFG_FRONT_PORT -> :$CFG_FRONT_TARGET"
  echo " switch     : factory-pod-select <repo>   (or factory-select from any member)"
  echo "======================================================"
  echo ""
  pod_select_loop
}

# ── main ─────────────────────────────────────────────────────────────────────
main() {
  rm -f "$FACTORY_BOOTSTRAP_READY" "$FACTORY_BOOTSTRAP_BOOTED" "$FACTORY_BOOTSTRAP_HEALTHY" "$FACTORY_HOOKS_REPORT"
  rm -rf "$FACTORY_HOOKS_DIR"
  factory_read_config
  log "starting container for $CFG_USER (${CFG_HOSTNAME:-no hostname}); repo $CFG_REPO_DIR${CFG_POD_ROLE:+; pod member on :$CFG_SSH_PORT}"

  # The manifest is copied where factory-start/-sync can find it from an ssh
  # shell that has none of this process's env; a pod member LINKS the pod
  # record beside it for the same reason (factory-start's workspace windows,
  # factory-sync's workspace pass, factory-select's member list) -- a link,
  # not a copy, so the record is never stale: the engine and the applier
  # rewrite the mounted file IN PLACE and the :ro mount follows the inode.
  mkdir -p "$FACTORY_STATE_DIR"
  cp "$FACTORY_MANIFEST" "$FACTORY_STATE_DIR/manifest.json"; chmod 644 "$FACTORY_STATE_DIR/manifest.json"
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    ln -sfn "$CFG_POD_FILE" "$FACTORY_STATE_DIR/pod.json"
  fi

  install_egress_ca
  install_machine_egress

  start_tailscale
  if [ "$CFG_POD_ROLE" != "repo" ] && [ -n "${TAILSCALE_AUTH_KEY:-}" ] && [ -n "${CFG_TS_HOSTNAME:-}" ]; then
    supervise_tailscale &
    TAILSCALE_WATCHDOG_PID=$!
  fi
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    supervise_pod_namespace &
    POD_NS_WATCHDOG_PID=$!
  fi
  ensure_repo_user
  prepare_caches
  prepare_volumes
  write_ssh_keysource
  ensure_own_hostkeys
  write_sshd_pod_conf
  prefetch_authorized_keys
  start_sshd
  supervise_ssh_keys &
  SSH_KEYS_WATCHDOG_PID=$!

  write_git_credentials
  clone_repo
  clone_workspaces
  setup_workspaces_root
  run_image_entrypoints
  run_hooks '.hooks.postClone' "$FACTORY_IMAGE_RUNS"
  run_hooks '.hooks.postClone'
  setup_postgres
  write_env_file

  if [ "$CFG_COORDINATION" = "yes" ]; then
    if setup_coordination; then
      log "coordination ready: gateway workspace $CFG_COORD_SPACE (factory-gateway pod status)"
      track_pod_repos || true
    else
      warn "coordination setup failed; dev container is fine, gateway unavailable"
    fi
  fi

  wait_compose_services
  run_hooks '.hooks.provision' "$FACTORY_IMAGE_RUNS"
  run_hooks '.hooks.provision'
  setup_agents
  write_shell_config
  start_inner_docker

  echo ""
  echo "======================================================"
  echo " orchestrator container ready"
  echo "======================================================"
  echo " user       : $CFG_USER"
  # A name under `localhost` is this machine's loopback, served over plain HTTP (the engine's webOrigin).
  case "$CFG_HOSTNAME" in
    "") ;;
    localhost|*.localhost) echo " hostname   : http://$CFG_HOSTNAME" ;;
    *) echo " hostname   : https://$CFG_HOSTNAME" ;;
  esac
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    echo " ssh        : ssh -p $CFG_SSH_PORT $CFG_REPO_USER@${CFG_TS_HOSTNAME:-<pod>}   (this member; :22 is the pod's selected repo)"
    echo " select     : factory-select <repo>   (moves the pod's public name and :22 here)"
  else
    [ -z "$CFG_TS_HOSTNAME" ] || echo " ssh        : ssh $CFG_REPO_USER@$CFG_TS_HOSTNAME   (over the tailnet$([ "$CFG_MOSH" = "true" ] && echo '; mosh works too'))"
  fi
  echo " repo       : $CFG_REPO_DIR"
  if [ "$CFG_POD_ROLE" = "repo" ]; then
    echo " tmux       : tmux attach -t workspaces   (ssh lands here; sessions: workspaces | $(mf '.repo.name') | one per sibling; prefix s)"
  else
    echo " tmux       : tmux attach -t $CFG_TMUX_SESSION"
  fi
  echo " commands   : factory-start | factory-sync [branch] | factory-auto-sync"
  [ "$CFG_COORDINATION" = "yes" ] && echo " coordination: factory-gateway pod status   (gateway workspace $CFG_COORD_SPACE)"
  [ "$(mf '.agents.codex')" = "true" ] && echo " codex      : configured -- login once: codex login --device-auth   (per user; no key is baked)"
  [ "$(mf '.agents.antigravity')" = "true" ] && echo " antigravity: configured -- login once: agy acp --login   (per user; no key is baked)"
  echo "======================================================"
  echo ""

  # Idempotent: creates only missing windows, so compose's restart policy
  # re-running this entrypoint brings the stack back without an ssh. Its
  # outcome is captured, not just warned about: a failed Procfile boot would
  # be invisible past this container's own tty, and the bootstrap marker below
  # would be written regardless.
  FACTORY_START_OUT=""
  FACTORY_START_STATUS_WORD=ok
  if FACTORY_START_OUT="$(sudo -u "$CFG_REPO_USER" -H factory-start 2>&1)"; then
    write_factory_start_status ok "$FACTORY_START_OUT"
  else
    FACTORY_START_STATUS_WORD=failed
    warn "factory-start failed; run it after ssh"
    write_factory_start_status failed "$FACTORY_START_OUT"
  fi
  printf '%s\n' "$FACTORY_START_OUT"
  mark_bootstrap "$FACTORY_START_STATUS_WORD"

  cleanup() {
    log "shutting down"
    kill "${TAILSCALE_WATCHDOG_PID:-}" 2>/dev/null || true
    kill "${POD_NS_WATCHDOG_PID:-}" 2>/dev/null || true
    kill "${SSH_KEYS_WATCHDOG_PID:-}" 2>/dev/null || true
    kill "${BROKER_PID:-}" 2>/dev/null || true
    kill "${DOCKERD_PID:-}" 2>/dev/null || true
    kill "${SSHD_PID:-}" 2>/dev/null || true
    kill "${TAILSCALED_PID:-}" 2>/dev/null || true
  }
  trap cleanup SIGTERM SIGINT
  wait
}

# Sourced for tests: functions only.
if [ -n "${FACTORY_ENTRYPOINT_SOURCED:-}" ]; then return 0 2>/dev/null || exit 0; fi
case "${FACTORY_POD_ROLE:-}" in
  net) main_net "$@" ;;
  *) main "$@" ;;
esac
