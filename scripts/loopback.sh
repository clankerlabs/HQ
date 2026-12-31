#!/bin/sh
# Runs a command where no network exists but loopback, as the user who called it:
#   scripts/loopback.sh COMMAND [ARGS]
#
# `pnpm test` runs the tests through it, so a test whose stand-in was missed cannot reach a real host (a
# cloud API with the runner's credentials in its environment, a registry, a provider download). A
# connection to anything but this machine fails at once with "network is unreachable", and the test
# names the host it dialled.
#
# An outer user namespace maps root to the caller, which may make the network namespace and bring
# loopback up; the inner one maps the caller back, with no capability, so the command sees its own
# uid and the permission bits mean what they do outside (a mode 0000 file is unreadable).
#
# Needs `unshare` with unprivileged user namespaces, and `ip`. Where they are missing the command
# runs as it is, with a note on stderr, unless LOOPBACK_REQUIRED=1 (the CI sets it): then it fails.
#
# A git hook (and a linked worktree) exports the repository that started the run. Every test that makes a
# repository of its own must see its own, so the command starts without those names.
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
[ "$#" -gt 0 ] || {
  echo "usage: loopback.sh COMMAND [ARGS]" >&2
  exit 2
}
if [ "${LOOPBACK_ACTIVE:-}" = 1 ]; then exec "$@"; fi
uid="$(id -u)" gid="$(id -g)"
if unshare --user --map-root-user --net -- sh -c 'ip link set lo up' >/dev/null 2>&1; then
  LOOPBACK_ACTIVE=1 exec unshare --user --map-root-user --net -- sh -eu -c '
    ip link set lo up
    uid="$1" gid="$2"
    shift 2
    exec unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
  ' sh "$uid" "$gid" "$@"
fi
if [ "${LOOPBACK_REQUIRED:-}" = 1 ]; then
  echo "loopback.sh: this host cannot make a network namespace (unshare --user --net, ip): refusing to run" >&2
  exit 1
fi
echo "loopback.sh: no network namespace here, so the command runs on the host's network" >&2
exec "$@"
