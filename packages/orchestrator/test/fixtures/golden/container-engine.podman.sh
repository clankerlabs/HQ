### the check ahead of the converge
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false

# ── this machine's check (the engine installs nothing on it) ─────────────────
if ! command -v podman >/dev/null 2>&1; then
  echo "this machine has no \`podman\` command: install Podman, or set containerEngine to the engine this machine has, then run the verb again" >&2
  exit 1
fi
if ! podman info >/dev/null 2>&1; then
  echo "\`podman info\` fails for $(id -un): start the container engine, and make this user able to use it (a rootless Podman needs the user's range in /etc/subuid and /etc/subgid), or set transport.local.runAs: root" >&2
  exit 1
fi
if ! podman compose version >/dev/null 2>&1; then
  echo "this machine's Podman runs no docker-compose (\`podman compose\` runs an external provider): install docker-compose, then run the verb again" >&2
  exit 1
fi

### the probe
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
echo "engine=podman"
for e in docker podman; do command -v "$e" >/dev/null 2>&1 && echo "present=$e"; done
if command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
  echo "answers=yes"
  echo "version=$(podman info --format '{{.Version.Version}}' 2>/dev/null)"
  echo "rootless=$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null | grep -q true && echo yes || echo no)"
  if podman compose version >/dev/null 2>&1; then echo "compose=yes"; else echo "compose=no"; fi
  echo "socket=$(podman info --format '{{.Host.RemoteSocket.Exists}}' 2>/dev/null | grep -q true && echo yes || echo no)"
  for p in docker-compose podman-compose; do command -v "$p" >/dev/null 2>&1 && { echo "provider=$p"; break; }; done
else
  echo "answers=no"
fi
echo "port-start=$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start 2>/dev/null || echo unknown)"

### the free disk
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
ROOT=$(docker info -f '{{.Store.GraphRoot}}' 2>/dev/null || echo /var/lib/containers/storage); free=$(df -BG --output=avail "$ROOT" 2>/dev/null | tail -1 | tr -dc 0-9); [ -z "$free" ] || echo "disk-free-gib=$free"
### the volumes' usage
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
ROOT=$(docker info -f '{{.Store.GraphRoot}}' 2>/dev/null || echo /var/lib/containers/storage); free=$(df -BG --output=avail "$ROOT" 2>/dev/null | tail -1 | tr -dc 0-9); [ -z "$free" ] || echo "disk-free-gib=$free"
for d in "$ROOT"/volumes/*/_data; do
  [ -d "$d" ] || continue
  kb=$(nice -n 19 du -sxk "$d" 2>/dev/null | cut -f1)
  v=${d#"$ROOT"/volumes/}; v=${v%/_data}
  [ -z "$kb" ] || echo "disk-volume=$v:$kb"
done
echo "disk-done=1"

### host down
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
set -eu
DIR='<the host's folder>'
# The label is read per container: `ps --format` has no `.Label` template on Podman, `inspect` has the same one on both engines.
busy=""
for c in $(docker ps -a --filter label=com.docker.compose.project.working_dir --format '{{.Names}}'); do
  wd="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$c")"
  case "$wd" in
    "$DIR/containers/"*) busy="${busy:+$busy
}$c" ;;
  esac
done
if [ -n "$busy" ]; then
  echo "host down: these containers are still provisioned on this machine; run container teardown for each first:" >&2
  echo "$busy" >&2
  exit 3
fi
traefik_project="$(docker inspect traefik --format '{{ index .Config.Labels "com.docker.compose.project" }}' 2>/dev/null || true)"
if [ -n "$traefik_project" ]; then
  docker compose -p "$traefik_project" down --remove-orphans
else
  docker rm -f traefik >/dev/null 2>&1 || true
fi
if docker network inspect traefik-public >/dev/null 2>&1; then
  docker network rm traefik-public >/dev/null     || { echo "host down: network traefik-public is still in use by:" >&2; docker network inspect traefik-public --format '{{range .Containers}}{{.Name}} {{end}}' >&2 || true; exit 4; }
fi
echo "host down: the gateway and Traefik are stopped; images and $DIR are kept"

### a project's front network members
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
echo "endpoints=$(docker ps --filter network='front' --format '{{.Names}}' 2>/dev/null | tr '\n' ' ' || true)"
### the default network's gateway
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
docker network inspect podman --format '{{range .Subnets}}{{.Gateway}}{{end}}' 2>/dev/null | head -n 1 || true
### the user-id remapping
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
echo off
### the machine's proxy on its loopback
# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "${1:-} ${2:-} ${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
# The machine's egress (pod/egress.ts): its proxy's variables and a copy of its CA.
mkdir -p '<data>/hq/hosts/local/egress-machine'
chmod 0755 '<data>/hq/hosts/local/egress-machine'
if [ "$(uname -s)" = Linux ]; then
  BRIDGE_IP=$(docker network inspect podman --format '{{range .Subnets}}{{.Gateway}}{{end}}' 2>/dev/null | head -n 1 || true)
  if [ -n "$BRIDGE_IP" ] && ! ( exec 3<>"/dev/tcp/$BRIDGE_IP/3128" ) 2>/dev/null; then
    echo "::error::the machine's proxy listens on this machine's loopback (port 3128) and nothing answers at $BRIDGE_IP:3128, the address a container dials it at: make the proxy listen on that address too (a container cannot reach 127.0.0.1 of the machine)" >&2
    exit 1
  fi
fi
