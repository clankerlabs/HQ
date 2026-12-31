#!/usr/bin/env bash
# Package-manager cache volumes, installed through (schema/cache.ts, container/cache.ts):
#
#   bash packages/orchestrator/scripts/cache-smoke.sh [workdir]
#
# Needs Docker and the registries (npm, PyPI) on the machine's own network. It renders two
# people's pods of one repository with the engine's own provisionPod (render-cache-smoke.ts),
# runs each pod's volume create lines, then installs in alice's pod and in bob's, timed. It
# asserts:
#   1. both pods were given the SAME pnpm and uv volumes, and they carry the cache label;
#   2. alice's pnpm install downloads every package, bob's downloads none (all reused) and is
#      faster (the best of three); alice's uv install prepares packages, bob's prepares none;
#   3. uv never prints its hard-link warning (the env file says UV_LINK_MODE=copy), while the
#      same uv install WITHOUT that line, in a fresh clone, does: the control that the warning
#      is real here (the cache and the clone are two mounts);
#   4. prepare_caches made each mount point uid 1000's, and the files bob read were written by
#      alice's pod as that same uid;
#   5. `container cache prune`'s script removes both volumes once no container uses them.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
work="${1:-$(mktemp -d)}"
mkdir -p "$work"
(cd "$here/.." && node scripts/render-cache-smoke.ts "$work")
# shellcheck disable=SC1091
. "$work/plan.env"

fail() {
  echo "cache-smoke: FAIL: $*" >&2
  exit 1
}
compose() { docker compose -p "cache-smoke-$1" -f "$work/$1/compose.json" "${@:2}"; }
cleanup() {
  for u in alice bob; do compose "$u" down -v --remove-orphans >/dev/null 2>&1 || true; done
  docker volume rm "$PNPM_VOLUME" "$UV_VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

for img in $(jq -r '.services[].image' "$work/alice/compose.json" | sort -u); do
  for attempt in 1 2 3 4; do
    docker pull --quiet "$img" >/dev/null && break
    [ "$attempt" = 4 ] && exit 1
    sleep $((attempt * 15))
  done
done

# 1. one volume per repository, manager, architecture and lockfile, whoever holds the pod.
for u in alice bob; do bash "$work/$u/volumes.sh"; done
for v in "$PNPM_VOLUME" "$UV_VOLUME"; do
  [ "$(docker volume inspect --format "{{index .Labels \"$CACHE_LABEL\"}}" "$v")" = 1 ] || fail "$v has no cache label"
done
[ "$(docker volume ls -q --filter "label=$CACHE_LABEL=1" | grep -c -e "^$PNPM_VOLUME\$" -e "^$UV_VOLUME\$")" = 2 ] || fail "the volumes are not there"

install() { # user service
  compose "$1" run --rm --no-deps "$2" >"$work/$1/$2.run.log" 2>&1 || {
    cat "$work/$1/$2.run.log"
    fail "$1's $2 install failed"
  }
}
for u in alice bob; do
  install "$u" pnpm
  install "$u" uv
  compose "$u" down -v >/dev/null 2>&1
done

ms() { cat "$work/$1/out/$2.ms"; }
progress() { grep -E '^Progress: resolved [0-9]+, reused [0-9]+, downloaded [0-9]+, added [0-9]+, done' "$work/$1/out/pnpm.log" | tail -1; }
field() { sed -nE "s/.* $2 ([0-9]+),.*/\1/p" <<<"$1"; }

# 2. the second pod installs from what the first downloaded.
pa="$(progress alice)"
pb="$(progress bob)"
[ -n "$pa" ] && [ -n "$pb" ] || fail "no pnpm progress line (alice: '$pa', bob: '$pb')"
[ "$(field "$pa" downloaded)" -gt 0 ] || fail "alice's pnpm install downloaded nothing: $pa"
[ "$(field "$pb" downloaded)" = 0 ] || fail "bob's pnpm install downloaded packages: $pb"
[ "$(field "$pb" reused)" = "$(field "$pa" downloaded)" ] || fail "bob reused fewer than alice downloaded: $pa / $pb"
# Both installs take about a second, so one slow moment of the machine can be longer than the download:
# bob's best of three fresh clones is what is compared, and each of them must download nothing.
best="$(ms bob pnpm)"
for _ in 2 3; do
  [ "$best" -ge "$(ms alice pnpm)" ] || break
  install bob pnpm
  compose bob down -v >/dev/null 2>&1
  pb="$(progress bob)"
  [ "$(field "$pb" downloaded)" = 0 ] || fail "bob's pnpm install downloaded packages: $pb"
  [ "$(ms bob pnpm)" -ge "$best" ] || best="$(ms bob pnpm)"
done
[ "$best" -lt "$(ms alice pnpm)" ] || fail "bob's pnpm install ($best ms, the best of three) was not faster than alice's ($(ms alice pnpm) ms)"
grep -qE '^Prepared [0-9]+ packages?' "$work/alice/out/uv.log" || fail "alice's uv install prepared nothing"
if grep -qE '^Prepared' "$work/bob/out/uv.log"; then fail "bob's uv install prepared packages (not from the cache)"; fi
grep -qE '^Installed [0-9]+ packages?' "$work/bob/out/uv.log" || fail "bob's uv install installed nothing"

# 3. no hard-link warning with the env file's UV_LINK_MODE; the warning without it.
for u in alice bob; do
  if grep -q 'Failed to hardlink' "$work/$u/out/uv.log"; then fail "$u's uv install warned about hard links"; fi
done
grep -q "^UV_LINK_MODE='copy'\$" "$work/alice/env" || fail "the env file does not set UV_LINK_MODE"
cp "$work/alice/out/uv.ms" "$work/alice/out/uv-first.ms"
cp "$work/alice/out/uv.log" "$work/alice/out/uv-first.log"
grep -v '^UV_LINK_MODE=' "$work/alice/env" >"$work/alice/env.nolink"
cp "$work/alice/env.nolink" "$work/alice/env"
install alice uv
compose alice down -v >/dev/null 2>&1
grep -q 'Failed to hardlink' "$work/alice/out/uv.log" || fail "the control (no UV_LINK_MODE) printed no hard-link warning: the cache and the clone were one mount"

# 4. owned by the repository user, written by the other pod as that user.
for v in "$PNPM_VOLUME" "$UV_VOLUME"; do
  owners="$(docker run --rm -v "$v:/c:ro" "$(jq -r '.services.pnpm.image' "$work/alice/compose.json")" sh -c 'stat -c %u /c; find /c ! -uid 1000 | head -3')"
  [ "$owners" = 1000 ] || fail "$v is not wholly the repository user's (uid 1000): $owners"
done

# 5. the prune removes what no container uses.
pruned="$(bash "$work/prune.sh")"
grep -qx "cache-removed=$PNPM_VOLUME" <<<"$pruned" || fail "the prune kept $PNPM_VOLUME: $pruned"
grep -qx "cache-removed=$UV_VOLUME" <<<"$pruned" || fail "the prune kept $UV_VOLUME: $pruned"

printf 'cache-smoke: %-6s pnpm %6s ms  (%s)\n' alice "$(ms alice pnpm)" "$pa" bob "$best" "$pb"
printf 'cache-smoke: %-6s uv   %6s ms  (%s)\n' alice "$(cat "$work/alice/out/uv-first.ms")" "$(grep -E '^Prepared' "$work/alice/out/uv-first.log")" bob "$(ms bob uv)" "$(grep -E '^Installed' "$work/bob/out/uv.log")"
echo "cache-smoke: ok ($PNPM_VOLUME, $UV_VOLUME)"
