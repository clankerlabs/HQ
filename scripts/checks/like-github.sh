#!/usr/bin/env bash
# Runs one check of the check cache on the last commit, in surroundings like the pipeline's runner, and
# saves its result when it passes (docs/check-cache.md):
#
#   scripts/checks/like-github.sh root|gateway
#
# A person's session differs from a runner in ways the tests notice: it may be root, sign its commits, hold a
# shallow clone, have more installed, or have old files in /tmp. So the check gets a fresh clone with the
# whole history, a user of its own when this is root, an empty home and /tmp, and only the environment named below.
#
# Exits 75 when the surroundings cannot be made here: the caller then runs its ordinary tests, and nothing is saved.
set -euo pipefail
umask 022
check="$1"
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cannot() {
  echo "check cache: $* -- running the ordinary tests, and saving nothing" >&2
  exit 75
}
[ "$(uname -s)" = Linux ] || cannot "the pipeline runs on Linux and this is $(uname -s)"
turbo="$root/node_modules/.bin/turbo"
[ -x "$turbo" ] || cannot "turbo is not installed (pnpm install)"

as=()
home="$HOME"
if [ "$(id -u)" = 0 ]; then
  user=hq-checks
  packages=()
  command -v ip >/dev/null || packages+=(iproute2)
  command -v ssh-keygen >/dev/null || packages+=(openssh-client)
  command -v sudo >/dev/null || packages+=(sudo)
  if [ "${#packages[@]}" -gt 0 ]; then
    { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${packages[@]}"; } >/dev/null 2>&1 \
      || cannot "could not install ${packages[*]}"
  fi
  id "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user" || cannot "could not make the user $user"
  home="$(getent passwd "$user" | cut -d: -f6)"
  sudo -n -u "$user" test -x "$(command -v node)" || cannot "the user $user cannot run $(command -v node)"
  as=(sudo -n -E -u "$user")
fi

work="$(mktemp -d "$home/check-XXXXXX")" || cannot "no folder to work in"
trap 'rm -rf "${work:?}"' EXIT
git clone --quiet --no-hardlinks "$root" "$work/repo" || cannot "could not clone the checkout"
clone=(git -C "$work/repo")
"${clone[@]}" remote set-url origin "$(git -C "$root" remote get-url origin)"
if [ "$("${clone[@]}" rev-parse --is-shallow-repository)" = true ]; then
  "${clone[@]}" fetch --quiet --unshallow origin || cannot "could not read the whole history"
fi
"${clone[@]}" fetch --quiet origin '+refs/tags/*:refs/tags/*' '+refs/heads/main:refs/remotes/origin/main' \
  || cannot "could not read the tags"
# A home of its own too: the tests leave files in it that the next run would find.
mkdir "$work/home"
state="$(node "$root/scripts/check-cache.ts" state "$work/repo")"

env=(
  "HOME=$work/home" LANG=C.UTF-8 "PATH=$(dirname "$(command -v node)"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  CI=true GITHUB_ACTIONS=true "CHECKS_STATE=$state" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  "TURBO_API=$TURBO_API" "TURBO_TEAM=$TURBO_TEAM" "TURBO_TOKEN=$TURBO_TOKEN" TURBO_TELEMETRY_DISABLED=1
)
for name in HTTPS_PROXY https_proxy NO_PROXY no_proxy; do
  if [ -n "${!name:-}" ]; then env+=("$name=${!name}"); fi
done
ca="${SSL_CERT_FILE:-${NODE_EXTRA_CA_CERTS:-}}"
if [ -n "$ca" ]; then
  cp "$ca" "$work/ca.crt"
  env+=("NODE_EXTRA_CA_CERTS=$work/ca.crt" "SSL_CERT_FILE=$work/ca.crt" "GIT_SSL_CAINFO=$work/ca.crt")
fi
# The umask is set again inside: sudo starts a user with the system's own.
run=(env -i "${env[@]}" sh -c 'umask 022 && exec "$@"' sh "$turbo" run "checks:$check" --cwd "$work/repo" --output-logs=full)

if [ "${#as[@]}" = 0 ]; then
  "${run[@]}"
  exit
fi
install -d -m 1777 "$work/tmp"
chown -R "$user" "$work/repo" "$work/home"
chmod 0755 "$work"
unshare -m true 2>/dev/null || cannot "no mount namespace here"
# The check's own /tmp, for it and nothing else on this machine.
unshare -m sh -c 'mount --bind "$1" /tmp && shift && exec "$@"' sh "$work/tmp" "${as[@]}" "${run[@]}"
