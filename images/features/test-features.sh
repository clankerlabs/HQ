#!/usr/bin/env bash
# Test the Features of this folder where the Dev Containers CLI is not (a cloud sandbox, a plain
# Docker host): each Feature is installed into a fresh container of the SLIM base image with
# install-feature.sh, the specification's own protocol, and its test/<id>/test.sh then runs in
# that container. In CI the specification's tool runs the same folders:
#
#   devcontainer features test --project-folder images/features --base-image <the slim base> --features <id>
#
# Usage: images/features/test-features.sh [--base-image IMAGE] [--keep] <id>... | all
#
#   --base-image  the image a Feature is installed into. Default: the slim base, built here from
#                 images/base/Dockerfile (--target slim) as `factory-features-test-base:slim`.
#
# Behind a proxy (HTTPS_PROXY, and SSL_CERT_FILE or NODE_EXTRA_CA_CERTS for its CA) the build and
# every container reach it through the machine's network, as `hq host images` does.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
base=""
ids=()
while [ $# -gt 0 ]; do
  case "$1" in
    --base-image)
      base="${2:?--base-image needs an image}"
      shift 2
      ;;
    all)
      while IFS= read -r d; do ids+=("$(basename "$d")"); done < <(find "$root/images/features/src" -mindepth 1 -maxdepth 1 -type d | sort)
      shift
      ;;
    -*)
      echo "test-features: unknown option $1" >&2
      exit 2
      ;;
    *)
      ids+=("$1")
      shift
      ;;
  esac
done
[ "${#ids[@]}" -gt 0 ] || {
  echo "usage: images/features/test-features.sh [--base-image IMAGE] <id>... | all" >&2
  exit 2
}

proxy="${HTTPS_PROXY:-${https_proxy:-}}"
ca="${SSL_CERT_FILE:-${NODE_EXTRA_CA_CERTS:-}}"
net=()
envs=()
if [ -n "$proxy" ]; then
  net=(--network host)
  envs+=(-e "HTTPS_PROXY=$proxy" -e "https_proxy=$proxy")
  [ -z "${NO_PROXY:-${no_proxy:-}}" ] || envs+=(-e "NO_PROXY=${NO_PROXY:-$no_proxy}" -e "no_proxy=${NO_PROXY:-$no_proxy}")
fi
cadir=""
if [ -n "$ca" ]; then
  [ -f "$ca" ] || {
    echo "test-features: the CA file $ca is not there" >&2
    exit 2
  }
  cadir="$(mktemp -d)"
  trap 'rm -rf "$cadir"' EXIT
  install -m 0644 -- "$ca" "$cadir/ca.crt"
fi

if [ -z "$base" ]; then
  base="factory-features-test-base:slim"
  build=(docker build --target slim --file "$root/images/base/Dockerfile" --tag "$base")
  [ -z "${BASE_REGISTRY:-}" ] || build+=(--build-arg "BASE_REGISTRY=$BASE_REGISTRY")
  if [ -n "$proxy" ]; then
    build+=("${net[@]}" --build-arg HTTPS_PROXY --build-arg https_proxy)
    export HTTPS_PROXY="$proxy" https_proxy="$proxy"
    for v in NO_PROXY no_proxy; do [ -z "${!v:-}" ] || {
      build+=(--build-arg "$v")
      export "${v?}"
    }; done
  fi
  if [ -n "$cadir" ]; then
    build+=(--build-context "egress=$cadir" --build-arg "NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/hq-egress/ca.crt")
  else
    build+=(--build-context "egress=$(mktemp -d)")
  fi
  "${build[@]}" "$root"
fi

failed=()
for id in "${ids[@]}"; do
  [ -f "$root/images/features/src/$id/devcontainer-feature.json" ] || {
    echo "test-features: no Feature '$id' in images/features/src" >&2
    exit 2
  }
  [ -f "$root/images/features/test/$id/test.sh" ] || {
    echo "test-features: Feature '$id' has no images/features/test/$id/test.sh" >&2
    exit 2
  }
  echo "================ $id ================"
  run=(docker run --rm "${net[@]}" "${envs[@]}" -v "$root/images/features:/features:ro")
  # Node's tools (pnpm, corepack) read the CA from their own variable, not the system store.
  [ -z "$cadir" ] || run+=(-v "$cadir/ca.crt:/tmp/test-ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/tmp/test-ca.crt)
  if "${run[@]}" --entrypoint bash "$base" -ec '
      if [ -f /tmp/test-ca.crt ]; then
        install -m 0644 /tmp/test-ca.crt /usr/local/share/ca-certificates/test-ca.crt
        update-ca-certificates >/dev/null
        sed -i "s/^URIs: http:/URIs: https:/" /etc/apt/sources.list.d/debian.sources 2>/dev/null || true
      fi
      install -m 0755 /features/test-lib.sh /usr/local/bin/dev-container-features-test-lib
      /features/install-feature.sh "/features/src/'"$id"'"
      # What the Feature'"'"'s containerEnv says is an ENV of the image it is installed into.
      eval "$(jq -r ".containerEnv // {} | to_entries[] | \"export \\(.key)=\\(.value | @sh)\"" "/features/src/'"$id"'/devcontainer-feature.json")"
      cd /tmp
      bash "/features/test/'"$id"'/test.sh"
    '; then
    echo "PASS $id"
  else
    echo "FAIL $id"
    failed+=("$id")
  fi
done
[ "${#failed[@]}" -eq 0 ] || {
  echo "failed: ${failed[*]}" >&2
  exit 1
}
echo "all passed: ${ids[*]}"
